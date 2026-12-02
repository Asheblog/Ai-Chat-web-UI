import { createAuthApi } from '../auth'
import type { AppConfig } from '../../config/app-config'
import { AuthServiceError, type AuthService } from '../../services/auth/auth-service'

const makeConfig = (cookieSecure: boolean): AppConfig =>
  ({
    server: {
      port: 3001,
      host: '0.0.0.0',
      displayHost: 'localhost',
      corsEnabled: true,
      corsOrigin: '*',
      cookieSecure,
    },
    storage: {
      root: '/tmp',
      publicPath: '/static',
      defaultRetentionDays: 30,
      baseUrl: '',
    },
    chat: {
      messageDedupeWindowMs: 1000,
    },
    retry: {
      upstream429Ms: 1000,
      upstream5xxMs: 2000,
    },
    modelCatalog: {
      ttlSeconds: 600,
      refreshIntervalMs: 600000,
    },
  }) as AppConfig

const createMockAuthService = (overrides: Partial<AuthService> = {}): AuthService => {
  const svc: Partial<AuthService> = {
    register: jest.fn(async (payload: any) => ({
      user: {
        id: 1,
        username: 'u',
        role: 'USER',
        status: 'ACTIVE',
        avatarUrl: null,
        personalPrompt: null,
      },
      token: 't',
      accessExpiresAt: '2026-12-02T01:00:00.000Z',
      refreshToken: 'rt-reg',
      refreshExpiresAt: '2026-12-16T00:00:00.000Z',
      sessionId: 'sess-reg',
      clientType: payload.clientType ?? 'web',
    })),
    login: jest.fn(async (payload: any) => ({
      user: {
        id: 1,
        username: 'u',
        role: 'USER',
        status: 'ACTIVE',
        avatarUrl: null,
        personalPrompt: null,
      },
      token: 't',
      accessExpiresAt: '2026-12-02T01:00:00.000Z',
      refreshToken: 'rt-login',
      refreshExpiresAt: '2026-12-16T00:00:00.000Z',
      sessionId: 'sess-login',
      clientType: payload.clientType ?? 'web',
    })),
    refresh: jest.fn(async () => ({
      user: {
        id: 1,
        username: 'u',
        role: 'USER',
        status: 'ACTIVE',
        avatarUrl: null,
        preferredModel: null,
        personalPrompt: null,
        contextEnabled: true,
      },
      token: 't-new',
      accessExpiresAt: '2026-12-02T02:00:00.000Z',
      refreshToken: 'rt-rotated',
      refreshExpiresAt: '2026-12-16T01:00:00.000Z',
      sessionId: 'sess-login',
      clientType: 'web' as const,
      graceHit: false,
    })),
    logout: jest.fn(async () => {}),
    resolveActorContext: jest.fn(),
    updatePassword: jest.fn(async () => ({
      user: { id: 1, username: 'u', role: 'USER' as const, status: 'ACTIVE' as const },
    })),
    listSessions: jest.fn(async () => []),
    revokeSession: jest.fn(async () => true),
    revokeOtherSessions: jest.fn(async () => 2),
    ...overrides,
  }
  return svc as AuthService
}

const makeAuthedMiddleware = (sessionId = 'sess-current') => async (c: any, next: any) => {
  c.set('actor', {
    type: 'user',
    id: 1,
    username: 'u',
    role: 'USER',
    status: 'ACTIVE',
    identifier: 'user:1',
    sessionId,
  })
  c.set('user', {
    id: 1,
    username: 'u',
    role: 'USER',
    status: 'ACTIVE',
    avatarUrl: null,
  })
  await next()
}

const readSetCookies = (res: Response): string[] => {
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers.getSetCookie()
  }
  const single = res.headers.get('set-cookie')
  return single ? [single] : []
}

describe('auth api', () => {
  it('sets secure access & refresh cookies and omits refreshToken from JSON for web register', async () => {
    const service = createMockAuthService()
    const app = createAuthApi({
      authService: service,
      config: makeConfig(true),
    })

    const res = await app.request('http://localhost/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'user1', password: 'password1' }),
    })

    expect(res.status).toBe(200)
    const cookies = readSetCookies(res)
    expect(cookies.some((c) => c.startsWith('token=t;') && c.includes('Secure') && c.includes('Path=/'))).toBe(true)
    expect(
      cookies.some(
        (c) =>
          c.startsWith('refresh_token=rt-reg;') &&
          c.includes('HttpOnly') &&
          c.includes('Secure') &&
          c.includes('Path=/api/auth'),
      ),
    ).toBe(true)
    const body = (await res.json()) as any
    expect(body.data.token).toBe('t')
    expect(body.data.refreshToken).toBeUndefined()
    expect(body.data.sessionId).toBe('sess-reg')
  })

  it('omits secure flag when disabled for web login', async () => {
    const service = createMockAuthService()
    const app = createAuthApi({
      authService: service,
      config: makeConfig(false),
    })

    const res = await app.request('http://localhost/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'user1', password: 'password1' }),
    })

    expect(res.status).toBe(200)
    const cookies = readSetCookies(res)
    expect(cookies.length).toBeGreaterThanOrEqual(2)
    expect(cookies.join('; ')).not.toContain('Secure')
    const body = (await res.json()) as any
    expect(body.data.refreshToken).toBeUndefined()
  })

  it('returns refreshToken in JSON body and skips cookies for desktop/mobile login', async () => {
    const service = createMockAuthService()
    const app = createAuthApi({
      authService: service,
      config: makeConfig(true),
    })

    const res = await app.request('http://localhost/login', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'X-Client-Type': 'desktop',
        'X-Device-Name': 'My Mac',
      },
      body: JSON.stringify({ username: 'user1', password: 'password1' }),
    })

    expect(res.status).toBe(200)
    expect(readSetCookies(res)).toHaveLength(0)
    const body = (await res.json()) as any
    expect(body.data.token).toBe('t')
    expect(body.data.refreshToken).toBe('rt-login')
    expect(body.data.accessExpiresAt).toBe('2026-12-02T01:00:00.000Z')
    expect(body.data.refreshExpiresAt).toBe('2026-12-16T00:00:00.000Z')
    expect(body.data.sessionId).toBe('sess-login')
    expect(service.login).toHaveBeenCalledWith(
      expect.objectContaining({
        clientType: 'desktop',
        deviceName: 'My Mac',
      }),
    )
  })

  it('POST /refresh rotates cookies for web and omits refreshToken from JSON', async () => {
    const service = createMockAuthService()
    const app = createAuthApi({
      authService: service,
      config: makeConfig(true),
    })

    const res = await app.request('http://localhost/refresh', {
      method: 'POST',
      headers: {
        cookie: 'refresh_token=rt-old',
      },
    })

    expect(res.status).toBe(200)
    const cookies = readSetCookies(res)
    expect(cookies.some((c) => c.startsWith('token=t-new;'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('refresh_token=rt-rotated;') && c.includes('Path=/api/auth'))).toBe(true)
    const body = (await res.json()) as any
    expect(body.data.token).toBe('t-new')
    expect(body.data.refreshToken).toBeUndefined()
  })

  it('POST /refresh handles grace hit without overwriting refresh_token cookie or returning refreshToken', async () => {
    const service = createMockAuthService({
      refresh: jest.fn(async () => ({
        user: {
          id: 1,
          username: 'u',
          role: 'USER' as const,
          status: 'ACTIVE' as const,
          avatarUrl: null,
          preferredModel: null,
          personalPrompt: null,
          contextEnabled: true,
        },
        token: 't-grace',
        accessExpiresAt: '2026-12-02T02:00:00.000Z',
        refreshToken: undefined,
        refreshExpiresAt: '2026-12-16T01:00:00.000Z',
        sessionId: 'sess-login',
        clientType: 'mobile' as const,
        graceHit: true,
      })),
    })
    const app = createAuthApi({
      authService: service,
      config: makeConfig(false),
    })

    const res = await app.request('http://localhost/refresh', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ refreshToken: 'rt-old' }),
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as any
    expect(body.data.token).toBe('t-grace')
    expect(body.data.refreshToken).toBeUndefined()
    expect(readSetCookies(res)).toHaveLength(0)
  })

  it('POST /refresh clears refresh_token cookie on terminal cookie error', async () => {
    const service = createMockAuthService({
      refresh: jest.fn(async () => {
        throw new AuthServiceError('Session has been revoked', 401, undefined, 'AUTH_SESSION_REVOKED')
      }),
    })
    const app = createAuthApi({
      authService: service,
      config: makeConfig(false),
    })

    const res = await app.request('http://localhost/refresh', {
      method: 'POST',
      headers: { cookie: 'refresh_token=rt-revoked' },
    })

    expect(res.status).toBe(401)
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'AUTH_SESSION_REVOKED',
    })
    const cookies = readSetCookies(res)
    expect(cookies.some((c) => c.startsWith('refresh_token=;') && c.includes('Path=/api/auth'))).toBe(true)
  })

  it('PUT /password returns 400 AUTH_PASSWORD_INCORRECT and passes currentSessionId', async () => {
    const service = createMockAuthService({
      updatePassword: jest.fn(async () => {
        throw new AuthServiceError('Current password is incorrect', 400, undefined, 'AUTH_PASSWORD_INCORRECT')
      }),
    })
    const app = createAuthApi({
      authService: service,
      config: makeConfig(false),
      actorMiddleware: makeAuthedMiddleware('sess-pw'),
      requireUserActor: async (_c, next) => next(),
    })

    const res = await app.request('http://localhost/password', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ currentPassword: 'wrong', newPassword: 'newpassword1' }),
    })

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchObject({
      success: false,
      code: 'AUTH_PASSWORD_INCORRECT',
    })
    expect(service.updatePassword).toHaveBeenCalledWith({
      userId: 1,
      currentPassword: 'wrong',
      newPassword: 'newpassword1',
      currentSessionId: 'sess-pw',
    })
  })

  it('POST /logout revokes session and clears both cookies', async () => {
    const service = createMockAuthService()
    const app = createAuthApi({
      authService: service,
      config: makeConfig(false),
    })

    const res = await app.request('http://localhost/logout', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        Authorization: 'Bearer access-tok',
      },
      body: JSON.stringify({ refreshToken: 'rt-to-revoke' }),
    })

    expect(res.status).toBe(200)
    expect(service.logout).toHaveBeenCalledWith({
      rawRefreshToken: 'rt-to-revoke',
      accessToken: 'access-tok',
    })
    const cookies = readSetCookies(res)
    expect(cookies.some((c) => c.startsWith('token=;') && c.includes('Path=/'))).toBe(true)
    expect(cookies.some((c) => c.startsWith('refresh_token=;') && c.includes('Path=/api/auth'))).toBe(true)
  })

  it('supports GET /sessions, DELETE /sessions/:id, and POST /sessions/revoke-others', async () => {
    const service = createMockAuthService({
      listSessions: jest.fn(async () => [
        {
          id: 'sess-current',
          clientType: 'desktop' as const,
          deviceName: 'PC',
          userAgent: 'Electron',
          ipAddress: '127.0.0.1',
          createdAt: '2026-12-01T00:00:00.000Z',
          lastUsedAt: '2026-12-02T00:00:00.000Z',
          expiresAt: '2027-03-01T00:00:00.000Z',
          current: true,
        },
      ]),
      revokeSession: jest.fn(async (_u, id) => id === 'sess-other'),
      revokeOtherSessions: jest.fn(async () => 3),
    })
    const app = createAuthApi({
      authService: service,
      config: makeConfig(false),
      actorMiddleware: makeAuthedMiddleware('sess-current'),
      requireUserActor: async (_c, next) => next(),
    })

    const listRes = await app.request('http://localhost/sessions')
    expect(listRes.status).toBe(200)
    const listBody = (await listRes.json()) as any
    expect(listBody.data.sessions).toHaveLength(1)
    expect(listBody.data.sessions[0].current).toBe(true)

    const delOk = await app.request('http://localhost/sessions/sess-other', { method: 'DELETE' })
    expect(delOk.status).toBe(200)

    const delMissing = await app.request('http://localhost/sessions/sess-nope', { method: 'DELETE' })
    expect(delMissing.status).toBe(404)

    const revokeOthers = await app.request('http://localhost/sessions/revoke-others', {
      method: 'POST',
    })
    expect(revokeOthers.status).toBe(200)
    expect((await revokeOthers.json()) as any).toMatchObject({
      success: true,
      data: { revokedCount: 3 },
    })
    expect(service.revokeOtherSessions).toHaveBeenCalledWith(1, 'sess-current')
  })
})
