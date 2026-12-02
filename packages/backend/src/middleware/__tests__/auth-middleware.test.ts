import { Hono } from 'hono'
import { createAuthMiddleware } from '../auth'
import type { AppConfig } from '../../config/app-config'

const makeConfig = (secure: boolean): AppConfig => ({
  server: {
    port: 3001,
    host: '0.0.0.0',
    displayHost: 'localhost',
    corsEnabled: true,
    corsOrigin: '*',
    cookieSecure: secure,
  },
  storage: {
    root: '/tmp',
    publicPath: '/static',
    defaultRetentionDays: 7,
    baseUrl: '',
  },
  chat: { messageDedupeWindowMs: 1000 },
  retry: { upstream429Ms: 1000, upstream5xxMs: 2000 },
  modelCatalog: { ttlSeconds: 600, refreshIntervalMs: 600000 },
} as AppConfig)

const buildAuthContextService = () => ({
  resolveActor: jest.fn().mockResolvedValue({
    actor: { type: 'anonymous', key: 'k', identifier: 'anon:k' },
    anonCookie: { key: 'anon-key', retentionDays: 1 },
  }),
})

describe('auth middleware factory', () => {
  it('sets secure flag from injected config when issuing anon cookie', async () => {
    const authContextService = buildAuthContextService()
    const { actorMiddleware } = createAuthMiddleware({
      config: makeConfig(true),
      authContextService: authContextService as any,
    })
    const app = new Hono()
    app.use('*', actorMiddleware)
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('http://localhost/')

    expect(res.status).toBe(200)
    const cookieHeader = res.headers.get('set-cookie') || ''
    expect(cookieHeader).toContain('Secure')
  })

  it('writes the renewed token cookie returned by the context service', async () => {
    const authContextService = {
      resolveActor: jest.fn().mockResolvedValue({
        actor: {
          type: 'user',
          id: 7,
          username: 'alice',
          role: 'USER',
          status: 'ACTIVE',
          identifier: 'user:7',
          preferredModel: null,
          avatarPath: null,
          personalPrompt: null,
        },
        authCookie: { token: 'renewed-token', maxAge: 30 * 24 * 60 * 60 },
      }),
    }
    const { actorMiddleware } = createAuthMiddleware({
      config: makeConfig(true),
      authContextService: authContextService as any,
    })
    const app = new Hono()
    app.use('*', actorMiddleware)
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('http://localhost/')

    expect(res.status).toBe(200)
    const cookieHeader = res.headers.get('set-cookie') || ''
    expect(cookieHeader).toContain('token=renewed-token')
    expect(cookieHeader).toMatch(/max-age=2592000/i)
    expect(cookieHeader).toContain('HttpOnly')
    expect(cookieHeader).toContain('Secure')
  })

  it('leaves the token cookie untouched when no renewal is needed', async () => {
    const authContextService = {
      resolveActor: jest.fn().mockResolvedValue({
        actor: {
          type: 'user',
          id: 7,
          username: 'alice',
          role: 'USER',
          status: 'ACTIVE',
          identifier: 'user:7',
          preferredModel: null,
          avatarPath: null,
          personalPrompt: null,
        },
        authCookie: null,
      }),
    }
    const { actorMiddleware } = createAuthMiddleware({
      config: makeConfig(false),
      authContextService: authContextService as any,
    })
    const app = new Hono()
    app.use('*', actorMiddleware)
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('http://localhost/')

    expect(res.status).toBe(200)
    expect(res.headers.get('set-cookie')).toBeNull()
  })

  it('omits secure flag when config disables it', async () => {
    const authContextService = buildAuthContextService()
    const { actorMiddleware } = createAuthMiddleware({
      config: makeConfig(false),
      authContextService: authContextService as any,
    })
    const app = new Hono()
    app.use('*', actorMiddleware)
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('http://localhost/')

    expect(res.status).toBe(200)
    const cookieHeader = res.headers.get('set-cookie') || ''
    expect(cookieHeader).not.toContain('Secure')
  })

  it('returns structured code on AUTH_TOKEN_EXPIRED and clears only token cookie, keeping refresh_token', async () => {
    const authContextService = {
      resolveActor: jest.fn().mockResolvedValue({
        actor: null,
        status: 401,
        code: 'AUTH_TOKEN_EXPIRED',
        error: 'Access token expired',
        clearAuth: true,
      }),
    }
    const { actorMiddleware } = createAuthMiddleware({
      config: makeConfig(false),
      authContextService: authContextService as any,
    })
    const app = new Hono()
    app.use('*', actorMiddleware)
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('http://localhost/')
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({
      success: false,
      code: 'AUTH_TOKEN_EXPIRED',
      error: 'Access token expired',
    })
    const cookies = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') || '']
    const joined = cookies.join('; ')
    expect(joined).toContain('token=;')
    expect(joined).not.toContain('refresh_token=')
  })

  it('deletes both token and refresh_token cookies on AUTH_SESSION_REVOKED', async () => {
    const authContextService = {
      resolveActor: jest.fn().mockResolvedValue({
        actor: null,
        status: 401,
        code: 'AUTH_SESSION_REVOKED',
        error: 'Session has been revoked',
        clearAuth: true,
        clearRefreshAuth: true,
      }),
    }
    const { actorMiddleware } = createAuthMiddleware({
      config: makeConfig(false),
      authContextService: authContextService as any,
    })
    const app = new Hono()
    app.use('*', actorMiddleware)
    app.get('/', (c) => c.text('ok'))

    const res = await app.request('http://localhost/')
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({
      success: false,
      code: 'AUTH_SESSION_REVOKED',
      error: 'Session has been revoked',
    })
    const cookies = res.headers.getSetCookie?.() ?? [res.headers.get('set-cookie') || '']
    expect(cookies.some((line) => line.startsWith('token=;') && line.includes('Path=/'))).toBe(true)
    expect(
      cookies.some((line) => line.startsWith('refresh_token=;') && line.includes('Path=/api/auth')),
    ).toBe(true)
  })

  it('returns AUTH_TOKEN_MISSING in requireUserActor for anonymous requests', async () => {
    const authContextService = buildAuthContextService()
    const { actorMiddleware, requireUserActor } = createAuthMiddleware({
      config: makeConfig(false),
      authContextService: authContextService as any,
    })
    const app = new Hono()
    app.get('/protected', actorMiddleware, requireUserActor, (c) => c.text('ok'))

    const res = await app.request('http://localhost/protected')
    expect(res.status).toBe(401)
    expect(await res.json()).toEqual({
      success: false,
      code: 'AUTH_TOKEN_MISSING',
      error: 'Authentication required',
    })
  })
})
