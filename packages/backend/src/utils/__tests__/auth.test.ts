import jwt from 'jsonwebtoken'
import {
  AUTH_ACCESS_TTL_SECONDS,
  AUTH_REFRESH_CLIENT_TTL_SECONDS,
  AUTH_REFRESH_GRACE_SECONDS,
  AUTH_REFRESH_WEB_TTL_SECONDS,
  AUTH_TOKEN_TTL_SECONDS,
  AuthUtils,
  buildAuthTokenCookieOptions,
  buildRefreshTokenCookieOptions,
  resolveAccessTokenTtlSeconds,
  resolveRefreshClientTtlSeconds,
  resolveRefreshGraceSeconds,
  resolveRefreshTtlSeconds,
  resolveRefreshWebTtlSeconds,
  resolveTokenTtlSeconds,
  shouldRenewAuthToken,
} from '../auth'

describe('resolveTokenTtlSeconds (legacy)', () => {
  it('falls back to 24h when unset', () => {
    expect(resolveTokenTtlSeconds(undefined)).toBe(24 * 60 * 60)
    expect(AUTH_TOKEN_TTL_SECONDS).toBe(AUTH_ACCESS_TTL_SECONDS)
    expect(AUTH_TOKEN_TTL_SECONDS).toBeGreaterThanOrEqual(60)
  })

  it('honours a valid override', () => {
    expect(resolveTokenTtlSeconds('2592000')).toBe(2592000)
  })

  it('rejects garbage and clamps the range', () => {
    expect(resolveTokenTtlSeconds('abc')).toBe(24 * 60 * 60)
    expect(resolveTokenTtlSeconds('')).toBe(24 * 60 * 60)
    expect(resolveTokenTtlSeconds('-1')).toBe(24 * 60 * 60)
    expect(resolveTokenTtlSeconds('0')).toBe(24 * 60 * 60)
    expect(resolveTokenTtlSeconds('10')).toBe(60)
    expect(resolveTokenTtlSeconds(String(400 * 24 * 60 * 60))).toBe(365 * 24 * 60 * 60)
  })
})

describe('dual-token TTL & grace resolvers', () => {
  it('defaults access TTL to 1h and clamps JWT_ACCESS_TTL_SECONDS to [60s, 30d]', () => {
    expect(resolveAccessTokenTtlSeconds(undefined, undefined)).toBe(3600)
    expect(resolveAccessTokenTtlSeconds('1800', '86400')).toBe(1800)
    expect(resolveAccessTokenTtlSeconds('10', undefined)).toBe(60)
    expect(resolveAccessTokenTtlSeconds(String(90 * 86400), undefined)).toBe(30 * 86400)
    expect(resolveAccessTokenTtlSeconds('bad', '86400')).toBe(3600)
  })

  it('falls back to legacy JWT_TTL_SECONDS when JWT_ACCESS_TTL_SECONDS is unset', () => {
    expect(resolveAccessTokenTtlSeconds(undefined, '86400')).toBe(86400)
    expect(resolveAccessTokenTtlSeconds('', '2592000')).toBe(2592000)
    expect(resolveAccessTokenTtlSeconds(undefined, String(400 * 86400))).toBe(365 * 86400)
  })

  it('resolves client-differentiated refresh TTLs and grace window', () => {
    expect(resolveRefreshWebTtlSeconds(undefined)).toBe(14 * 86400)
    expect(resolveRefreshWebTtlSeconds('100')).toBe(300)
    expect(resolveRefreshWebTtlSeconds(String(400 * 86400))).toBe(365 * 86400)

    expect(resolveRefreshClientTtlSeconds(undefined)).toBe(90 * 86400)
    expect(resolveRefreshClientTtlSeconds('100')).toBe(300)
    expect(resolveRefreshClientTtlSeconds(String(400 * 86400))).toBe(365 * 86400)

    expect(resolveRefreshTtlSeconds('web')).toBe(AUTH_REFRESH_WEB_TTL_SECONDS)
    expect(resolveRefreshTtlSeconds('desktop')).toBe(AUTH_REFRESH_CLIENT_TTL_SECONDS)
    expect(resolveRefreshTtlSeconds('mobile')).toBe(AUTH_REFRESH_CLIENT_TTL_SECONDS)

    expect(resolveRefreshGraceSeconds(undefined)).toBe(60)
    expect(resolveRefreshGraceSeconds('0')).toBe(0)
    expect(resolveRefreshGraceSeconds('500')).toBe(300)
    expect(resolveRefreshGraceSeconds('-5')).toBe(60)
    expect(AUTH_REFRESH_GRACE_SECONDS).toBeGreaterThanOrEqual(0)
  })

  it('builds cookie options with scoped refresh path /api/auth', () => {
    expect(buildAuthTokenCookieOptions(true, 3600)).toEqual({
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
      path: '/',
      maxAge: 3600,
    })
    expect(buildRefreshTokenCookieOptions(false, 14 * 86400)).toEqual({
      httpOnly: true,
      secure: false,
      sameSite: 'Lax',
      path: '/api/auth',
      maxAge: 14 * 86400,
    })
  })
})

describe('shouldRenewAuthToken', () => {
  const now = 1_700_000_000
  const ttl = 24 * 60 * 60

  it('does not renew while more than half of the TTL remains', () => {
    expect(shouldRenewAuthToken({ exp: now + 20 * 60 * 60 }, now, ttl)).toBe(false)
  })

  it('renews once the remaining lifetime drops below half of the TTL', () => {
    expect(shouldRenewAuthToken({ exp: now + 60 * 60 }, now, ttl)).toBe(true)
    expect(shouldRenewAuthToken({ exp: now - 1 }, now, ttl)).toBe(true)
  })

  it('falls back to iat when the payload has no exp', () => {
    expect(shouldRenewAuthToken({ iat: now - 60 * 60 }, now, ttl)).toBe(false)
    expect(shouldRenewAuthToken({ iat: now - 13 * 60 * 60 }, now, ttl)).toBe(true)
  })

  it('renews payloads that carry neither exp nor iat', () => {
    expect(shouldRenewAuthToken({}, now, ttl)).toBe(true)
    expect(shouldRenewAuthToken(null, now, ttl)).toBe(true)
  })
})

describe('AuthUtils token helpers', () => {
  it('embeds sid when provided and distinguishes expired vs invalid tokens', () => {
    const valid = AuthUtils.generateToken(
      { userId: 42, username: 'alice', role: 'USER', sid: 'sess-123' },
      3600,
    )
    const detailedValid = AuthUtils.verifyTokenDetailed(valid)
    expect(detailedValid.ok).toBe(true)
    if (detailedValid.ok) {
      expect(detailedValid.payload.sid).toBe('sess-123')
      expect(detailedValid.payload.userId).toBe(42)
    }

    const expired = AuthUtils.generateToken(
      { userId: 42, username: 'alice', role: 'USER', sid: 'sess-exp' },
      -10,
    )
    expect(AuthUtils.verifyTokenDetailed(expired)).toEqual({ ok: false, reason: 'expired' })
    expect(AuthUtils.verifyToken(expired)).toBeNull()

    const decodedExpired = AuthUtils.verifyTokenIgnoringExpiration(expired)
    expect(decodedExpired?.sid).toBe('sess-exp')
    expect(decodedExpired?.userId).toBe(42)

    const forged = jwt.sign({ userId: 42, sid: 'sess-forged' }, 'wrong-secret')
    expect(AuthUtils.verifyTokenDetailed(forged)).toEqual({ ok: false, reason: 'invalid' })
    expect(AuthUtils.verifyTokenIgnoringExpiration(forged)).toBeNull()
  })

  it('generates high-entropy refresh tokens and deterministic sha256 hashes', () => {
    const r1 = AuthUtils.generateRefreshToken()
    const r2 = AuthUtils.generateRefreshToken()
    expect(r1).not.toBe(r2)
    expect(r1.length).toBeGreaterThanOrEqual(60)
    expect(AuthUtils.hashRefreshToken(r1)).toHaveLength(64)
    expect(AuthUtils.hashRefreshToken(r1)).toBe(AuthUtils.hashRefreshToken(r1))
  })
})
