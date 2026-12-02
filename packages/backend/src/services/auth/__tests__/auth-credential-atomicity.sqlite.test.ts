import { createTempPrismaDatabase, type TempPrismaDatabase } from '../../../__tests__/helpers/temp-prisma-db'
import { AuthSessionService } from '../auth-session-service'
import { AuthService } from '../auth-service'
import { UserService } from '../../users/user-service'
import { AuthUtils } from '../../../utils/auth'

/**
 * 真实 SQLite 用例：改密/禁用与"撤销设备会话"必须同事务提交。
 * 用 auth_sessions 上的 BEFORE UPDATE 触发器制造针对性的写失败（测试 fixture，不是利用代码），
 * 断言失败后用户的密码/状态回滚、会话未被撤销。
 */
jest.setTimeout(180_000)

const OLD_PASSWORD = 'OldPass123'
const NEW_PASSWORD = 'NewPass456'
const ACTOR_PASSWORD = 'ActorPass123'

const FAIL_SESSION_UPDATE_TRIGGER = `CREATE TRIGGER fail_auth_session_update
BEFORE UPDATE ON auth_sessions
BEGIN
  SELECT RAISE(ABORT, 'injected auth session revoke failure');
END`

describe('credential rotation and session revocation are atomic (real SQLite)', () => {
  let db: TempPrismaDatabase
  let actorId: number
  let targetId: number
  let sessionService: AuthSessionService
  let authService: AuthService
  let userService: UserService
  let targetOldHash: string

  beforeAll(async () => {
    db = createTempPrismaDatabase()
    targetOldHash = await AuthUtils.hashPassword(OLD_PASSWORD)
    const actor = await db.prisma.user.create({
      data: {
        username: 'actor',
        hashedPassword: await AuthUtils.hashPassword(ACTOR_PASSWORD),
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    })
    actorId = actor.id
    const target = await db.prisma.user.create({
      data: { username: 'target', hashedPassword: targetOldHash, role: 'USER', status: 'ACTIVE' },
    })
    targetId = target.id

    sessionService = new AuthSessionService({ prisma: db.prisma })
    authService = new AuthService({
      prisma: db.prisma,
      authUtils: AuthUtils,
      authSessionService: sessionService,
    })
    userService = new UserService({
      prisma: db.prisma,
      authUtils: AuthUtils,
      authSessionService: sessionService,
    })
  })

  afterAll(async () => {
    if (db) await db.cleanup()
  })

  beforeEach(async () => {
    await db.prisma.$executeRawUnsafe('DROP TRIGGER IF EXISTS fail_auth_session_update')
    await db.prisma.authSession.deleteMany({})
    await db.prisma.user.update({
      where: { id: targetId },
      data: { hashedPassword: targetOldHash, status: 'ACTIVE', rejectionReason: null },
    })
  })

  const currentHash = async () =>
    (await db.prisma.user.findUniqueOrThrow({ where: { id: targetId } })).hashedPassword

  const seedTwoSessions = async () => {
    const current = await sessionService.createSession({ userId: targetId, clientType: 'desktop' })
    const other = await sessionService.createSession({ userId: targetId, clientType: 'web' })
    return { current, other }
  }

  test('updatePassword rolls back the password write when session revocation fails', async () => {
    const { current } = await seedTwoSessions()
    await db.prisma.$executeRawUnsafe(FAIL_SESSION_UPDATE_TRIGGER)

    await expect(
      authService.updatePassword({
        userId: targetId,
        currentPassword: OLD_PASSWORD,
        newPassword: NEW_PASSWORD,
        currentSessionId: current.session.id,
      }),
    ).rejects.toThrow()

    expect(await currentHash()).toBe(targetOldHash)
    expect(await AuthUtils.verifyPassword(OLD_PASSWORD, await currentHash())).toBe(true)

    const rows = await db.prisma.authSession.findMany({ where: { userId: targetId } })
    expect(rows).toHaveLength(2)
    expect(rows.every((row) => row.revokedAt === null)).toBe(true)
    await expect(sessionService.isSessionActive(current.session.id, targetId)).resolves.toBe(true)
  })

  test('resetPassword rolls back the password write when session revocation fails', async () => {
    await seedTwoSessions()
    await db.prisma.$executeRawUnsafe(FAIL_SESSION_UPDATE_TRIGGER)

    await expect(
      userService.resetPassword(targetId, 'AnotherPass789', actorId),
    ).rejects.toThrow()

    expect(await currentHash()).toBe(targetOldHash)
    const rows = await db.prisma.authSession.findMany({ where: { userId: targetId } })
    expect(rows.every((row) => row.revokedAt === null)).toBe(true)
  })

  test('disabling a user rolls back the status write when session revocation fails', async () => {
    await seedTwoSessions()
    await db.prisma.$executeRawUnsafe(FAIL_SESSION_UPDATE_TRIGGER)

    await expect(
      userService.updateStatus(targetId, 'DISABLED', 'policy violation', actorId),
    ).rejects.toThrow()

    const user = await db.prisma.user.findUniqueOrThrow({ where: { id: targetId } })
    expect(user.status).toBe('ACTIVE')
    expect(user.rejectionReason).toBeNull()
    const rows = await db.prisma.authSession.findMany({ where: { userId: targetId } })
    expect(rows.every((row) => row.revokedAt === null)).toBe(true)
  })

  test('commits both writes when revocation succeeds', async () => {
    const { current, other } = await seedTwoSessions()

    const result = await authService.updatePassword({
      userId: targetId,
      currentPassword: OLD_PASSWORD,
      newPassword: NEW_PASSWORD,
      currentSessionId: current.session.id,
    })

    expect(result.user.id).toBe(targetId)
    expect(await AuthUtils.verifyPassword(NEW_PASSWORD, await currentHash())).toBe(true)
    await expect(sessionService.isSessionActive(current.session.id, targetId)).resolves.toBe(true)
    const revokedOther = await db.prisma.authSession.findUniqueOrThrow({ where: { id: other.session.id } })
    expect(revokedOther.revokedAt).toBeInstanceOf(Date)
  })

  test('commits both writes when disabling succeeds', async () => {
    await seedTwoSessions()

    const updated = await userService.updateStatus(targetId, 'DISABLED', 'policy violation', actorId)

    expect(updated.status).toBe('DISABLED')
    const user = await db.prisma.user.findUniqueOrThrow({ where: { id: targetId } })
    expect(user.status).toBe('DISABLED')
    const rows = await db.prisma.authSession.findMany({
      where: { userId: targetId, revokedAt: null },
    })
    expect(rows).toHaveLength(0)
  })
})
