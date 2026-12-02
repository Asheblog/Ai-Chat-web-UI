import { AuthService, AuthServiceError } from '../auth-service'
import type { AuthSessionService } from '../auth-session-service'

const createMockPrisma = () => {
  const prisma = {
    user: {
      count: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
    },
    systemSetting: {
      findUnique: jest.fn(),
    },
  } as any
  // 事务替身：把事务客户端指回同一组替身，便于断言"事务内"的写入与撤销
  prisma.$transaction = (fn: (tx: any) => unknown) => fn(prisma)
  return prisma
}

const mockAuthUtils = {
  validateUsername: jest.fn(() => true),
  validatePassword: jest.fn(() => true),
  hashPassword: jest.fn(async (value: string) => `hashed:${value}`),
  verifyPassword: jest.fn(async (value: string, stored: string) => stored === `hashed:${value}`),
  generateToken: jest.fn(() => 'jwt-token'),
  verifyTokenIgnoringExpiration: jest.fn(),
}

const mockInspectQuota = jest.fn(async () => ({
  scope: 'USER',
  identifier: 'user:1',
  dailyLimit: 10,
  usedCount: 0,
  remaining: 10,
  lastResetAt: new Date('2024-01-01T00:00:00Z'),
  unlimited: false,
  customDailyLimit: null,
  usingDefaultLimit: true,
}))

const stubDetermineBaseUrl = jest.fn(() => 'http://example.com')
const stubResolveAvatarUrl = jest.fn((path: string | null) => (path ? `http://example.com/${path}` : null))

const createService = (
  prisma: any,
  overrides: Partial<ConstructorParameters<typeof AuthService>[0]> = {},
) =>
  new AuthService({
    prisma,
    authUtils: mockAuthUtils,
    inspectActorQuota: mockInspectQuota as any,
    determineProfileImageBaseUrl: stubDetermineBaseUrl as any,
    resolveProfileImageUrl: stubResolveAvatarUrl as any,
    now: () => new Date('2024-01-02T00:00:00Z'),
    ...overrides,
  })

describe('AuthService', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  test('register grants admin and token for first user', async () => {
    const prisma = createMockPrisma()
    prisma.user.count.mockResolvedValue(0)
    prisma.user.findUnique.mockResolvedValue(null)
    prisma.user.create.mockResolvedValue({
      id: 1,
      username: 'alice',
      role: 'ADMIN',
      status: 'ACTIVE',
      avatarPath: null,
      personalPrompt: null,
    })
    const service = createService(prisma)

    const result = await service.register({ username: 'alice', password: 'Password123' })

    expect(result.user.role).toBe('ADMIN')
    expect(result.user.status).toBe('ACTIVE')
    expect(result.user.personalPrompt).toBeNull()
    expect(result.token).toBe('jwt-token')
    expect(prisma.user.create).toHaveBeenCalled()
  })

  test('register rejects when registration is disabled', async () => {
    const prisma = createMockPrisma()
    prisma.user.count.mockResolvedValue(1)
    prisma.systemSetting.findUnique.mockResolvedValue({ value: 'false' })
    const service = createService(prisma)

    await expect(service.register({ username: 'bob', password: 'Password123' })).rejects.toMatchObject({
      statusCode: 403,
    })
  })

  test('login blocks pending users with 423 AUTH_ACCOUNT_PENDING', async () => {
    const prisma = createMockPrisma()
    prisma.user.findUnique.mockResolvedValue({
      id: 2,
      username: 'eve',
      hashedPassword: 'hashed:secret',
      role: 'USER',
      status: 'PENDING',
      rejectionReason: 'waiting',
      avatarPath: null,
      preferredModelId: null,
      preferredConnectionId: null,
      preferredModelRawId: null,
      personalPrompt: null,
    })
    const service = createService(prisma)

    await expect(service.login({ username: 'eve', password: 'secret', request: new Request('http://localhost') }))
      .rejects
      .toEqual(expect.objectContaining<Partial<AuthServiceError>>({
        statusCode: 423,
        code: 'AUTH_ACCOUNT_PENDING',
      }))
  })

  test('login creates AuthSession when session service is wired and embeds sid in JWT', async () => {
    const prisma = createMockPrisma()
    prisma.user.findUnique.mockResolvedValue({
      id: 3,
      username: 'neo',
      hashedPassword: 'hashed:matrix',
      role: 'USER',
      status: 'ACTIVE',
      rejectionReason: null,
      avatarPath: 'avatar.png',
      preferredModelId: 'gpt-4',
      preferredConnectionId: 9,
      preferredModelRawId: 'gpt-4o',
      personalPrompt: 'play nice',
      contextEnabled: false,
    })
    const authSessionService = {
      createSession: jest.fn(async () => ({
        session: {
          id: 'sess-desktop-1',
          expiresAt: new Date('2024-04-01T00:00:00.000Z'),
        },
        refreshToken: 'opaque-refresh-1',
      })),
    } as unknown as AuthSessionService
    const service = createService(prisma, { authSessionService })

    const result = await service.login({
      username: 'neo',
      password: 'matrix',
      request: new Request('http://localhost'),
      clientType: 'desktop',
      deviceName: 'Win11',
    })

    expect(mockAuthUtils.generateToken).toHaveBeenCalledWith({
      userId: 3,
      username: 'neo',
      role: 'USER',
      sid: 'sess-desktop-1',
    })
    expect(result.token).toBe('jwt-token')
    expect(result.refreshToken).toBe('opaque-refresh-1')
    expect(result.sessionId).toBe('sess-desktop-1')
    expect(result.clientType).toBe('desktop')
    expect(result.accessExpiresAt).toBeDefined()
    expect(result.refreshExpiresAt).toBe('2024-04-01T00:00:00.000Z')
    expect(result.user.avatarUrl).toBe('http://example.com/avatar.png')
    expect(result.user.personalPrompt).toBe('play nice')
    expect(result.user.contextEnabled).toBe(false)
    expect(result.quota).toBeTruthy()
  })

  test('updatePassword returns 400 AUTH_PASSWORD_INCORRECT on wrong password (not 401)', async () => {
    const prisma = createMockPrisma()
    prisma.user.findUnique.mockResolvedValue({
      id: 4,
      username: 'trinity',
      role: 'USER',
      status: 'ACTIVE',
      hashedPassword: 'hashed:oldpass',
    })
    const service = createService(prisma)

    await expect(
      service.updatePassword({
        userId: 4,
        currentPassword: 'wrong-password',
        newPassword: 'newpass123',
      }),
    ).rejects.toMatchObject({
      statusCode: 400,
      code: 'AUTH_PASSWORD_INCORRECT',
    })
  })

  test('updatePassword persists new hash and revokes other sessions while keeping current session', async () => {
    const prisma = createMockPrisma()
    prisma.user.findUnique.mockResolvedValue({
      id: 4,
      username: 'trinity',
      role: 'USER',
      status: 'ACTIVE',
      hashedPassword: 'hashed:oldpass',
    })
    prisma.user.update.mockResolvedValue({})
    const authSessionService = {
      revokeAllForUser: jest.fn(async () => 2),
    } as unknown as AuthSessionService
    const service = createService(prisma, { authSessionService })

    const result = await service.updatePassword({
      userId: 4,
      currentPassword: 'oldpass',
      newPassword: 'newpass123',
      currentSessionId: 'sess-current',
    })

    expect(result.user.id).toBe(4)
    expect(prisma.user.update).toHaveBeenCalledWith({
      where: { id: 4 },
      data: { hashedPassword: 'hashed:newpass123' },
    })
    expect(authSessionService.revokeAllForUser).toHaveBeenCalledWith(4, 'sess-current', prisma)
  })

  test('logout revokes by refreshToken and verified accessToken sid even when expired', async () => {
    const prisma = createMockPrisma()
    const authSessionService = {
      revokeByRefreshToken: jest.fn(async () => true),
      revokeSessionById: jest.fn(async () => true),
    } as unknown as AuthSessionService
    mockAuthUtils.verifyTokenIgnoringExpiration.mockReturnValue({
      userId: 9,
      username: 'neo',
      role: 'USER',
      sid: 'sess-expired-jwt',
    })
    const service = createService(prisma, { authSessionService })

    await service.logout({
      rawRefreshToken: 'raw-ref',
      accessToken: 'expired-jwt',
    })

    expect(authSessionService.revokeByRefreshToken).toHaveBeenCalledWith('raw-ref')
    expect(authSessionService.revokeSessionById).toHaveBeenCalledWith('sess-expired-jwt', 9)
  })

  test('refresh mints fresh access token and propagates rotated refreshToken or grace hit', async () => {
    const prisma = createMockPrisma()
    const authSessionService = {
      refreshSession: jest
        .fn()
        .mockResolvedValueOnce({
          session: {
            id: 'sess-1',
            clientType: 'mobile',
            expiresAt: new Date('2024-04-01T00:00:00.000Z'),
          },
          user: {
            id: 5,
            username: 'morpheus',
            role: 'ADMIN',
            status: 'ACTIVE',
            rejectionReason: null,
            avatarPath: 'icon.png',
            preferredModelId: 'm1',
            preferredConnectionId: 2,
            preferredModelRawId: 'raw',
            personalPrompt: null,
            contextEnabled: true,
          },
          rotatedRefreshToken: 'new-refresh',
          graceHit: false,
        })
        .mockResolvedValueOnce({
          session: {
            id: 'sess-1',
            clientType: 'mobile',
            expiresAt: new Date('2024-04-01T00:00:00.000Z'),
          },
          user: {
            id: 5,
            username: 'morpheus',
            role: 'ADMIN',
            status: 'ACTIVE',
            rejectionReason: null,
            avatarPath: null,
            preferredModelId: null,
            preferredConnectionId: null,
            preferredModelRawId: null,
            personalPrompt: null,
            contextEnabled: true,
          },
          rotatedRefreshToken: undefined,
          graceHit: true,
        }),
    } as unknown as AuthSessionService
    const service = createService(prisma, { authSessionService })

    const rotated = await service.refresh({
      rawRefreshToken: 'old-refresh',
      request: new Request('http://localhost'),
    })
    expect(rotated.token).toBe('jwt-token')
    expect(rotated.refreshToken).toBe('new-refresh')
    expect(rotated.sessionId).toBe('sess-1')
    expect(rotated.graceHit).toBe(false)

    const grace = await service.refresh({
      rawRefreshToken: 'old-refresh',
      request: new Request('http://localhost'),
    })
    expect(grace.refreshToken).toBeUndefined()
    expect(grace.graceHit).toBe(true)
  })

  test('resolveActorContext returns merged actor context without redundant user queries', async () => {
    const prisma = createMockPrisma()
    const createdAt = new Date('2024-03-01T00:00:00Z')
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 5,
      username: 'morpheus',
      role: 'ADMIN',
      status: 'ACTIVE',
      createdAt,
      preferredModelId: 'm1',
      preferredConnectionId: 2,
      preferredModelRawId: 'raw',
      avatarPath: 'icon.png',
      personalPrompt: null,
      contextEnabled: false,
    })
    const service = createService(prisma)

    const actor = {
      type: 'user' as const,
      id: 5,
      username: 'morpheus',
      role: 'ADMIN' as const,
      status: 'ACTIVE' as const,
      identifier: 'user:5',
    }

    const result = await service.resolveActorContext(actor, new Request('http://localhost'))

    expect(prisma.user.findUnique).toHaveBeenCalledTimes(1)
    expect(result.actor).toMatchObject({ id: 5 })
    expect(result.user?.createdAt).toEqual(createdAt)
    expect(result.user?.avatarUrl).toBe('http://example.com/icon.png')
    expect(result.user?.personalPrompt).toBeNull()
    expect(result.user?.contextEnabled).toBe(false)
    expect(result.preferredModel?.modelId).toBe('m1')
    expect(result.quota).toBeTruthy()
  })
})
