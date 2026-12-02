import { createTempPrismaDatabase, type TempPrismaDatabase } from '../../../__tests__/helpers/temp-prisma-db'
import { AuthSessionService } from '../auth-session-service'
import { AuthUtils } from '../../../utils/auth'

/**
 * 真实 SQLite 用例：mock prisma 无法证明 CAS 原子性、唯一索引行为与 DateTime 比较。
 * 使用仓库既有的 createTempPrismaDatabase（临时文件库 + prisma db push），不接触任何真实库。
 */
jest.setTimeout(180_000)

const WEB_TTL_MS = 14 * 24 * 60 * 60 * 1000
const CLIENT_TTL_MS = 90 * 24 * 60 * 60 * 1000

describe('AuthSessionService (real SQLite)', () => {
  let db: TempPrismaDatabase
  let userId: number

  beforeAll(async () => {
    db = createTempPrismaDatabase()
    const user = await db.prisma.user.create({
      data: { username: 'alice', hashedPassword: 'hashed', status: 'ACTIVE' },
    })
    userId = user.id
  })

  afterAll(async () => {
    if (db) await db.cleanup()
  })

  beforeEach(async () => {
    await db.prisma.authSession.deleteMany({})
  })

  const buildService = (options: {
    now?: () => Date
    graceSeconds?: number
  } = {}) =>
    new AuthSessionService({
      prisma: db.prisma,
      now: options.now,
      graceSeconds: options.graceSeconds ?? 60,
    })

  test('persists only the sha256 of the refresh token with client-differentiated expiry', async () => {
    const now = new Date('2026-12-02T00:00:00.000Z')
    const service = buildService({ now: () => now })

    const web = await service.createSession({ userId, clientType: 'web' })
    const desktop = await service.createSession({
      userId,
      clientType: 'desktop',
      deviceName: 'MacBook Pro',
    })

    expect(web.session.expiresAt.getTime() - now.getTime()).toBe(WEB_TTL_MS)
    expect(desktop.session.expiresAt.getTime() - now.getTime()).toBe(CLIENT_TTL_MS)

    const row = await db.prisma.authSession.findUniqueOrThrow({ where: { id: web.session.id } })
    expect(row.tokenHash).toBe(AuthUtils.hashRefreshToken(web.refreshToken))
    expect(row.tokenHash).not.toBe(web.refreshToken)
    expect(row.createdAt.getTime()).toBe(now.getTime())
    expect(row.lastUsedAt.getTime()).toBe(now.getTime())
    expect(row.deviceName).toBeNull()

    const desktopRow = await db.prisma.authSession.findUniqueOrThrow({
      where: { id: desktop.session.id },
    })
    expect(desktopRow.deviceName).toBe('MacBook Pro')
  })

  test('rotates atomically and slides expiry in the database', async () => {
    const created = new Date('2026-12-02T00:00:00.000Z')
    const create = buildService({ now: () => created })
    const { session, refreshToken } = await create.createSession({ userId, clientType: 'web' })
    const oldHash = AuthUtils.hashRefreshToken(refreshToken)

    const rotatedAt = new Date('2026-12-02T01:00:00.000Z')
    const rotate = buildService({ now: () => rotatedAt })
    const result = await rotate.refreshSession({ rawRefreshToken: refreshToken })

    expect(result.graceHit).toBe(false)
    expect(result.rotatedRefreshToken).toBeTruthy()

    const row = await db.prisma.authSession.findUniqueOrThrow({ where: { id: session.id } })
    expect(row.tokenHash).toBe(AuthUtils.hashRefreshToken(result.rotatedRefreshToken!))
    expect(row.previousTokenHash).toBe(oldHash)
    expect(row.previousTokenValidUntil?.getTime()).toBe(rotatedAt.getTime() + 60_000)
    expect(row.lastUsedAt.getTime()).toBe(rotatedAt.getTime())
    expect(row.expiresAt.getTime()).toBe(rotatedAt.getTime() + WEB_TTL_MS)
    expect(row.revokedAt).toBeNull()
  })

  test('concurrent refresh inside the grace window rotates once and never revokes', async () => {
    const create = buildService()
    const { session, refreshToken } = await create.createSession({ userId, clientType: 'desktop' })

    const service = buildService()
    const [first, second] = await Promise.all([
      service.refreshSession({ rawRefreshToken: refreshToken }),
      service.refreshSession({ rawRefreshToken: refreshToken }),
    ])

    const outcomes = [first, second]
    const rotated = outcomes.filter((entry) => entry.rotatedRefreshToken)
    expect(rotated).toHaveLength(1)
    expect(outcomes.filter((entry) => entry.graceHit)).toHaveLength(1)

    const row = await db.prisma.authSession.findUniqueOrThrow({ where: { id: session.id } })
    expect(row.revokedAt).toBeNull()
    expect(row.tokenHash).toBe(AuthUtils.hashRefreshToken(rotated[0].rotatedRefreshToken!))
    expect(row.previousTokenHash).toBe(AuthUtils.hashRefreshToken(refreshToken))
    expect(row.tokenHash).not.toBe(row.previousTokenHash)
  })

  test('supports successive rotations without violating the previousTokenHash unique index', async () => {
    const first = buildService()
    const created = await first.createSession({ userId, clientType: 'web' })

    const second = await first.refreshSession({ rawRefreshToken: created.refreshToken })
    const third = await first.refreshSession({ rawRefreshToken: second.rotatedRefreshToken! })
    const fourth = await first.refreshSession({ rawRefreshToken: third.rotatedRefreshToken! })

    const row = await db.prisma.authSession.findUniqueOrThrow({ where: { id: created.session.id } })
    expect(row.tokenHash).toBe(AuthUtils.hashRefreshToken(fourth.rotatedRefreshToken!))
    expect(row.previousTokenHash).toBe(AuthUtils.hashRefreshToken(third.rotatedRefreshToken!))
    expect(row.revokedAt).toBeNull()

    const total = await db.prisma.authSession.count({ where: { userId } })
    expect(total).toBe(1)
  })

  test('replay of the previous token after the grace window revokes the session in the database', async () => {
    const service = buildService({ graceSeconds: 0 })
    const created = await service.createSession({ userId, clientType: 'mobile' })

    const rotated = await service.refreshSession({ rawRefreshToken: created.refreshToken })
    expect(rotated.rotatedRefreshToken).toBeTruthy()

    await expect(
      service.refreshSession({ rawRefreshToken: created.refreshToken }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'AUTH_SESSION_REVOKED' })

    const row = await db.prisma.authSession.findUniqueOrThrow({ where: { id: created.session.id } })
    expect(row.revokedAt).toBeInstanceOf(Date)
    await expect(
      service.refreshSession({ rawRefreshToken: rotated.rotatedRefreshToken! }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'AUTH_SESSION_REVOKED' })
  })

  test('rejects an expired session row using real DATETIME comparison', async () => {
    const created = new Date('2026-12-02T00:00:00.000Z')
    const creator = buildService({ now: () => created })
    const { refreshToken } = await creator.createSession({ userId, clientType: 'web' })

    const afterExpiry = new Date(created.getTime() + WEB_TTL_MS + 60_000)
    const late = buildService({ now: () => afterExpiry })

    await expect(late.refreshSession({ rawRefreshToken: refreshToken })).rejects.toMatchObject({
      statusCode: 401,
      code: 'AUTH_REFRESH_EXPIRED',
    })

    const rows = await late.listActiveSessions(userId, null)
    expect(rows).toHaveLength(0)
  })

  test('revokeByRefreshToken also matches the previously rotated hash', async () => {
    const service = buildService()
    const created = await service.createSession({ userId, clientType: 'desktop' })
    await service.refreshSession({ rawRefreshToken: created.refreshToken })

    await expect(service.revokeByRefreshToken(created.refreshToken)).resolves.toBe(true)

    const row = await db.prisma.authSession.findUniqueOrThrow({ where: { id: created.session.id } })
    expect(row.revokedAt).toBeInstanceOf(Date)
    await expect(service.isSessionActive(created.session.id, userId)).resolves.toBe(false)
  })

  test('lists only active sessions, newest used first, marking the current one', async () => {
    const t0 = new Date('2026-12-02T00:00:00.000Z')
    const t1 = new Date('2026-12-02T02:00:00.000Z')
    const first = buildService({ now: () => t0 })
    const old = await first.createSession({ userId, clientType: 'web', deviceName: 'old' })
    const second = buildService({ now: () => t1 })
    const fresh = await second.createSession({ userId, clientType: 'desktop', deviceName: 'fresh' })
    await second.revokeSessionById(old.session.id, userId)

    const rows = await second.listActiveSessions(userId, fresh.session.id)
    expect(rows.map((row) => row.id)).toEqual([fresh.session.id])
    expect(rows[0]).toMatchObject({ clientType: 'desktop', current: true, deviceName: 'fresh' })
    expect(rows[0].expiresAt).toBe(fresh.session.expiresAt.toISOString())
  })

  test('tokens older than the two-slot rotation window are rejected as AUTH_REFRESH_INVALID', async () => {
    // 记录当前契约：只保留 current + previous 两枚哈希，更早的令牌无法归属到会话，
    // 因此只能按无效令牌拒绝，不能判定为 reuse 并吊销会话（见评审报告）。
    const service = buildService()
    const created = await service.createSession({ userId, clientType: 'web' })
    const second = await service.refreshSession({ rawRefreshToken: created.refreshToken })
    const third = await service.refreshSession({ rawRefreshToken: second.rotatedRefreshToken! })

    await expect(
      service.refreshSession({ rawRefreshToken: created.refreshToken }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'AUTH_REFRESH_INVALID' })

    const row = await db.prisma.authSession.findUniqueOrThrow({ where: { id: created.session.id } })
    expect(row.revokedAt).toBeNull()
    await expect(
      service.refreshSession({ rawRefreshToken: third.rotatedRefreshToken! }),
    ).resolves.toMatchObject({ graceHit: false })
  })

  test('a request that lost the CAS race re-reads the row and lands in the grace window', async () => {
    const service = buildService()
    const created = await service.createSession({ userId, clientType: 'desktop' })
    const oldHash = AuthUtils.hashRefreshToken(created.refreshToken)

    // 竞态落败请求读到的正是轮换前的快照
    const staleRow = await db.prisma.authSession.findUniqueOrThrow({
      where: { id: created.session.id },
      include: { user: true },
    })
    const winner = await service.refreshSession({ rawRefreshToken: created.refreshToken })
    expect(winner.rotatedRefreshToken).toBeTruthy()

    const losingPrisma = {
      authSession: {
        findFirst: jest.fn(async () => staleRow),
        // 真实库：tokenHash 已被赢家改掉，CAS 必然返回 count 0
        updateMany: jest.fn((args: unknown) => db.prisma.authSession.updateMany(args as never)),
        findUnique: jest.fn((args: unknown) => db.prisma.authSession.findUnique(args as never)),
      },
    }
    const loser = new AuthSessionService({ prisma: losingPrisma as never, graceSeconds: 60 })

    const result = await loser.refreshSession({ rawRefreshToken: created.refreshToken })

    expect(result.graceHit).toBe(true)
    expect(result.rotatedRefreshToken).toBeUndefined()
    expect(losingPrisma.authSession.updateMany).toHaveBeenCalledTimes(1)
    expect(losingPrisma.authSession.updateMany.mock.calls[0][0]).toMatchObject({
      where: { id: created.session.id, tokenHash: oldHash, revokedAt: null },
    })

    const row = await db.prisma.authSession.findUniqueOrThrow({ where: { id: created.session.id } })
    expect(row.revokedAt).toBeNull()
    expect(row.tokenHash).toBe(AuthUtils.hashRefreshToken(winner.rotatedRefreshToken!))
  })
})
