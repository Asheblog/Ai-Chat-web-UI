import { AuthSessionService } from '../auth-session-service'
import { AuthServiceError } from '../auth-error'
import { AuthUtils } from '../../../utils/auth'

const createMockPrisma = () => ({
  authSession: {
    create: jest.fn(),
    findFirst: jest.fn(),
    findUnique: jest.fn(),
    findMany: jest.fn(),
    updateMany: jest.fn(),
    deleteMany: jest.fn(),
  },
})

const makeActiveUser = (overrides: Record<string, unknown> = {}) => ({
  id: 7,
  username: 'alice',
  role: 'USER',
  status: 'ACTIVE',
  rejectionReason: null,
  avatarPath: null,
  preferredModelId: null,
  preferredConnectionId: null,
  preferredModelRawId: null,
  personalPrompt: null,
  contextEnabled: true,
  ...overrides,
})

describe('AuthSessionService', () => {
  const baseTime = new Date('2026-12-01T00:00:00.000Z')

  test('createSession applies client-differentiated TTLs (web 14d vs desktop/mobile 90d) and hashes refresh token', async () => {
    const prisma = createMockPrisma()
    prisma.authSession.create.mockImplementation(async ({ data }: any) => ({
      id: `sid-${data.clientType}`,
      ...data,
      previousTokenHash: null,
      previousTokenValidUntil: null,
      revokedAt: null,
    }))
    prisma.authSession.deleteMany.mockResolvedValue({ count: 0 })

    let seq = 0
    const service = new AuthSessionService({
      prisma: prisma as any,
      authUtils: {
        generateRefreshToken: () => `raw-token-${++seq}`,
        hashRefreshToken: AuthUtils.hashRefreshToken,
      },
      now: () => baseTime,
    })

    const web = await service.createSession({ userId: 7, clientType: 'web' })
    const desktop = await service.createSession({
      userId: 7,
      clientType: 'desktop',
      deviceName: 'MacBook Pro',
    })
    const mobile = await service.createSession({
      userId: 7,
      clientType: 'mobile',
      deviceName: 'Pixel 9',
    })

    expect(web.session.expiresAt.getTime() - baseTime.getTime()).toBe(14 * 86400 * 1000)
    expect(desktop.session.expiresAt.getTime() - baseTime.getTime()).toBe(90 * 86400 * 1000)
    expect(mobile.session.expiresAt.getTime() - baseTime.getTime()).toBe(90 * 86400 * 1000)
    expect(web.session.tokenHash).toBe(AuthUtils.hashRefreshToken(web.refreshToken))
    expect(web.session.tokenHash).not.toBe(web.refreshToken)
  })

  test('refreshSession rotates token atomically and slides expiry forward', async () => {
    const prisma = createMockPrisma()
    const rawOld = 'old-refresh-token'
    const oldHash = AuthUtils.hashRefreshToken(rawOld)
    const now = new Date('2026-12-05T12:00:00.000Z')

    prisma.authSession.findFirst.mockResolvedValue({
      id: 'sess-1',
      userId: 7,
      clientType: 'desktop',
      deviceName: 'WinPC',
      userAgent: 'Electron',
      ipAddress: '127.0.0.1',
      tokenHash: oldHash,
      previousTokenHash: null,
      previousTokenValidUntil: null,
      createdAt: baseTime,
      lastUsedAt: baseTime,
      expiresAt: new Date('2027-03-01T00:00:00.000Z'),
      revokedAt: null,
      user: makeActiveUser(),
    })
    prisma.authSession.updateMany.mockResolvedValue({ count: 1 })

    const service = new AuthSessionService({
      prisma: prisma as any,
      authUtils: {
        generateRefreshToken: () => 'rotated-refresh-token',
        hashRefreshToken: AuthUtils.hashRefreshToken,
      },
      now: () => now,
      graceSeconds: 60,
    })

    const result = await service.refreshSession({ rawRefreshToken: rawOld })

    expect(result.graceHit).toBe(false)
    expect(result.rotatedRefreshToken).toBe('rotated-refresh-token')
    expect(result.session.previousTokenHash).toBe(oldHash)
    expect(result.session.tokenHash).toBe(AuthUtils.hashRefreshToken('rotated-refresh-token'))
    expect(result.session.previousTokenValidUntil?.getTime()).toBe(now.getTime() + 60_000)
    expect(result.session.expiresAt.getTime()).toBe(now.getTime() + 90 * 86400 * 1000)
  })

  test('concurrent refresh inside 60s grace window succeeds without rotating or revoking', async () => {
    const prisma = createMockPrisma()
    const rawOld = 'old-refresh-token'
    const oldHash = AuthUtils.hashRefreshToken(rawOld)
    const now = new Date('2026-12-05T12:00:30.000Z')

    // Case A: request arrives after rotation and directly matches previousTokenHash
    prisma.authSession.findFirst.mockResolvedValueOnce({
      id: 'sess-1',
      userId: 7,
      clientType: 'mobile',
      deviceName: null,
      userAgent: null,
      ipAddress: null,
      tokenHash: AuthUtils.hashRefreshToken('newest-token'),
      previousTokenHash: oldHash,
      previousTokenValidUntil: new Date('2026-12-05T12:01:00.000Z'),
      createdAt: baseTime,
      lastUsedAt: new Date('2026-12-05T12:00:00.000Z'),
      expiresAt: new Date('2027-03-05T12:00:00.000Z'),
      revokedAt: null,
      user: makeActiveUser(),
    })

    const service = new AuthSessionService({
      prisma: prisma as any,
      now: () => now,
      graceSeconds: 60,
    })

    const graceDirect = await service.refreshSession({ rawRefreshToken: rawOld })
    expect(graceDirect.graceHit).toBe(true)
    expect(graceDirect.rotatedRefreshToken).toBeUndefined()
    expect(prisma.authSession.updateMany).not.toHaveBeenCalled()

    // Case B: two concurrent requests both see tokenHash === oldHash; loser gets count === 0 and re-fetches
    prisma.authSession.findFirst.mockResolvedValueOnce({
      id: 'sess-1',
      userId: 7,
      clientType: 'mobile',
      deviceName: null,
      userAgent: null,
      ipAddress: null,
      tokenHash: oldHash,
      previousTokenHash: null,
      previousTokenValidUntil: null,
      createdAt: baseTime,
      lastUsedAt: baseTime,
      expiresAt: new Date('2027-03-01T00:00:00.000Z'),
      revokedAt: null,
      user: makeActiveUser(),
    })
    prisma.authSession.updateMany.mockResolvedValueOnce({ count: 0 })
    prisma.authSession.findUnique.mockResolvedValueOnce({
      id: 'sess-1',
      userId: 7,
      clientType: 'mobile',
      deviceName: null,
      userAgent: null,
      ipAddress: null,
      tokenHash: AuthUtils.hashRefreshToken('winner-token'),
      previousTokenHash: oldHash,
      previousTokenValidUntil: new Date('2026-12-05T12:01:00.000Z'),
      createdAt: baseTime,
      lastUsedAt: new Date('2026-12-05T12:00:29.000Z'),
      expiresAt: new Date('2027-03-05T12:00:29.000Z'),
      revokedAt: null,
    })

    const graceRace = await service.refreshSession({ rawRefreshToken: rawOld })
    expect(graceRace.graceHit).toBe(true)
    expect(graceRace.rotatedRefreshToken).toBeUndefined()
  })

  test('replay outside grace window revokes session and throws 401 AUTH_SESSION_REVOKED', async () => {
    const prisma = createMockPrisma()
    const rawOld = 'stolen-old-token'
    const oldHash = AuthUtils.hashRefreshToken(rawOld)
    const now = new Date('2026-12-05T12:05:00.000Z')

    prisma.authSession.findFirst.mockResolvedValue({
      id: 'sess-compromised',
      userId: 7,
      clientType: 'desktop',
      deviceName: null,
      userAgent: null,
      ipAddress: null,
      tokenHash: AuthUtils.hashRefreshToken('current-token'),
      previousTokenHash: oldHash,
      previousTokenValidUntil: new Date('2026-12-05T12:01:00.000Z'), // expired 4m ago
      createdAt: baseTime,
      lastUsedAt: new Date('2026-12-05T12:00:00.000Z'),
      expiresAt: new Date('2027-03-05T12:00:00.000Z'),
      revokedAt: null,
      user: makeActiveUser(),
    })
    prisma.authSession.updateMany.mockResolvedValue({ count: 1 })

    const service = new AuthSessionService({
      prisma: prisma as any,
      now: () => now,
    })

    await expect(service.refreshSession({ rawRefreshToken: rawOld })).rejects.toMatchObject({
      statusCode: 401,
      code: 'AUTH_SESSION_REVOKED',
    } satisfies Partial<AuthServiceError>)

    expect(prisma.authSession.updateMany).toHaveBeenCalledWith({
      where: { id: 'sess-compromised', revokedAt: null },
      data: { revokedAt: now },
    })
  })

  test('rejects expired, revoked, invalid refresh tokens and disabled users with exact codes', async () => {
    const prisma = createMockPrisma()
    const now = new Date('2026-12-10T00:00:00.000Z')
    const service = new AuthSessionService({ prisma: prisma as any, now: () => now })

    prisma.authSession.findFirst.mockResolvedValueOnce(null)
    await expect(service.refreshSession({ rawRefreshToken: 'missing' })).rejects.toMatchObject({
      statusCode: 401,
      code: 'AUTH_REFRESH_INVALID',
    })

    prisma.authSession.findFirst.mockResolvedValueOnce({
      id: 's-rev',
      userId: 7,
      clientType: 'web',
      tokenHash: AuthUtils.hashRefreshToken('revoked'),
      previousTokenHash: null,
      previousTokenValidUntil: null,
      createdAt: baseTime,
      lastUsedAt: baseTime,
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      revokedAt: baseTime,
      user: makeActiveUser(),
    })
    await expect(service.refreshSession({ rawRefreshToken: 'revoked' })).rejects.toMatchObject({
      statusCode: 401,
      code: 'AUTH_SESSION_REVOKED',
    })

    prisma.authSession.findFirst.mockResolvedValueOnce({
      id: 's-exp',
      userId: 7,
      clientType: 'web',
      tokenHash: AuthUtils.hashRefreshToken('expired'),
      previousTokenHash: null,
      previousTokenValidUntil: null,
      createdAt: baseTime,
      lastUsedAt: baseTime,
      expiresAt: new Date('2026-12-09T23:59:59.000Z'),
      revokedAt: null,
      user: makeActiveUser(),
    })
    await expect(service.refreshSession({ rawRefreshToken: 'expired' })).rejects.toMatchObject({
      statusCode: 401,
      code: 'AUTH_REFRESH_EXPIRED',
    })

    prisma.authSession.findFirst.mockResolvedValueOnce({
      id: 's-dis',
      userId: 7,
      clientType: 'desktop',
      tokenHash: AuthUtils.hashRefreshToken('disabled'),
      previousTokenHash: null,
      previousTokenValidUntil: null,
      createdAt: baseTime,
      lastUsedAt: baseTime,
      expiresAt: new Date('2027-01-01T00:00:00.000Z'),
      revokedAt: null,
      user: makeActiveUser({ status: 'DISABLED', rejectionReason: 'banned' }),
    })
    prisma.authSession.updateMany.mockResolvedValueOnce({ count: 1 })
    await expect(service.refreshSession({ rawRefreshToken: 'disabled' })).rejects.toMatchObject({
      statusCode: 403,
      code: 'AUTH_ACCOUNT_DISABLED',
    })
  })

  test('lists active sessions marking current and enforces ownership on revoke', async () => {
    const prisma = createMockPrisma()
    const now = new Date('2026-12-02T00:00:00.000Z')
    const service = new AuthSessionService({ prisma: prisma as any, now: () => now })

    prisma.authSession.findMany.mockResolvedValue([
      {
        id: 'sess-current',
        userId: 7,
        clientType: 'desktop',
        deviceName: 'Work PC',
        userAgent: 'Electron/33',
        ipAddress: '10.0.0.1',
        createdAt: baseTime,
        lastUsedAt: now,
        expiresAt: new Date('2027-03-02T00:00:00.000Z'),
        revokedAt: null,
      },
      {
        id: 'sess-other',
        userId: 7,
        clientType: 'mobile',
        deviceName: 'Android',
        userAgent: 'Expo',
        ipAddress: '10.0.0.2',
        createdAt: baseTime,
        lastUsedAt: baseTime,
        expiresAt: new Date('2027-03-01T00:00:00.000Z'),
        revokedAt: null,
      },
    ])

    const list = await service.listActiveSessions(7, 'sess-current')
    expect(list).toHaveLength(2)
    expect(list[0]).toMatchObject({ id: 'sess-current', clientType: 'desktop', current: true })
    expect(list[1]).toMatchObject({ id: 'sess-other', clientType: 'mobile', current: false })

    prisma.authSession.updateMany.mockResolvedValueOnce({ count: 1 })
    await expect(service.revokeSessionById('sess-other', 7)).resolves.toBe(true)
    expect(prisma.authSession.updateMany).toHaveBeenCalledWith({
      where: { id: 'sess-other', revokedAt: null, userId: 7 },
      data: { revokedAt: now },
    })

    prisma.authSession.updateMany.mockResolvedValueOnce({ count: 1 })
    await expect(service.revokeAllForUser(7, 'sess-current')).resolves.toBe(1)
    expect(prisma.authSession.updateMany).toHaveBeenCalledWith({
      where: { userId: 7, revokedAt: null, id: { not: 'sess-current' } },
      data: { revokedAt: now },
    })
  })
})
