import { Context, Next } from 'hono'
import type { ContentfulStatusCode } from 'hono/utils/http-status'
import { getCookie, setCookie, deleteCookie } from 'hono/cookie'
import type { Actor } from '../types'
import {
  determineProfileImageBaseUrl,
  resolveProfileImageUrl,
} from '../utils/profile-images'
import { authContextService as defaultAuthContextService } from '../services/auth/auth-context-service'
import { getAppConfig, type AppConfig } from '../config/app-config'
import {
  AUTH_REFRESH_COOKIE,
  AUTH_TOKEN_COOKIE,
  buildAuthTokenCookieOptions,
} from '../utils/auth'

const ANON_COOKIE_KEY = 'anon_key'
const COOKIE_PATH_ROOT: Parameters<typeof deleteCookie>[2] = { path: '/' }
const COOKIE_PATH_AUTH: Parameters<typeof deleteCookie>[2] = { path: '/api/auth' }

export interface AuthMiddlewareDeps {
  config?: AppConfig
  authContextService?: typeof defaultAuthContextService
}

const toContentfulStatus = (status: number): ContentfulStatusCode => {
  if (status === 101 || status === 204 || status === 205 || status === 304) {
    return 200 as ContentfulStatusCode
  }
  if (status < 100 || status > 599) {
    return 500 as ContentfulStatusCode
  }
  return status as ContentfulStatusCode
}

const ensureAnonCookie = (c: Context, key: string, retentionDays: number, secure: boolean) => {
  const cookieOptions: Parameters<typeof setCookie>[3] = {
    httpOnly: true,
    sameSite: 'Lax',
    secure,
    path: '/',
  }
  if (retentionDays > 0) {
    cookieOptions.maxAge = retentionDays * 24 * 60 * 60
  }
  setCookie(c, ANON_COOKIE_KEY, key, cookieOptions)
}

export const createAuthMiddleware = (deps: AuthMiddlewareDeps = {}) => {
  const appConfig = deps.config ?? getAppConfig()

  const actorMiddleware = async (c: Context, next: Next) => {
    const ctxSvc = deps.authContextService ?? defaultAuthContextService
    const authHeader = c.req.header('Authorization')
    let authCookie: string | null = null
    let anonCookie: string | null = null
    try {
      authCookie = getCookie(c, AUTH_TOKEN_COOKIE) || null
    } catch {}
    try {
      anonCookie = getCookie(c, ANON_COOKIE_KEY) || null
    } catch {}

    const result = await ctxSvc.resolveActor({
      authHeader,
      authCookie,
      anonCookie,
    })
    if (!result.actor) {
      if (result.clearAuth) {
        try {
          deleteCookie(c, AUTH_TOKEN_COOKIE, COOKIE_PATH_ROOT)
        } catch {}
      }
      if (result.clearRefreshAuth) {
        try {
          deleteCookie(c, AUTH_REFRESH_COOKIE, COOKIE_PATH_AUTH)
        } catch {}
      }
      if (result.clearAnon) {
        try {
          deleteCookie(c, ANON_COOKIE_KEY, COOKIE_PATH_ROOT)
        } catch {}
      }
      const errorBody = {
        success: false,
        ...(result.code ? { code: result.code } : {}),
        error: result.error ?? (result.status === 401 ? 'Unauthorized' : 'Forbidden'),
      }
      if (result.status === 401) {
        return c.json(errorBody, 401)
      }
      return c.json(errorBody, toContentfulStatus(result.status ?? 403))
    }

    c.set('actor', result.actor)

    if (result.actor.type === 'user') {
      const baseUrl = determineProfileImageBaseUrl({ request: c.req.raw })
      const avatarUrl = resolveProfileImageUrl(result.actor.avatarPath ?? null, baseUrl)
      c.set('user', {
        id: result.actor.id,
        username: result.actor.username,
        role: result.actor.role,
        status: result.actor.status,
        avatarUrl: avatarUrl ?? null,
      })
      // 滑动续期（仅旧版无 sid 令牌回退）：接近过期时把新令牌写回 Cookie
      if (result.authCookie) {
        try {
          setCookie(
            c,
            AUTH_TOKEN_COOKIE,
            result.authCookie.token,
            buildAuthTokenCookieOptions(appConfig.server.cookieSecure, result.authCookie.maxAge),
          )
        } catch {}
      }
    } else if (result.anonCookie) {
      ensureAnonCookie(
        c,
        result.anonCookie.key,
        result.anonCookie.retentionDays,
        appConfig.server.cookieSecure,
      )
    }

    await next()
  }

  const requireUserActor = async (c: Context, next: Next) => {
    const actor = c.get('actor') as Actor | undefined
    if (!actor || actor.type !== 'user') {
      return c.json(
        {
          success: false,
          code: 'AUTH_TOKEN_MISSING',
          error: 'Authentication required',
        },
        401,
      )
    }
    await next()
  }

  // 管理员权限中间件
  const adminOnlyMiddleware = async (c: Context, next: Next) => {
    const actor = c.get('actor') as Actor | undefined

    if (!actor || actor.type !== 'user' || actor.role !== 'ADMIN') {
      return c.json(
        {
          success: false,
          error: 'Admin access required',
        },
        403,
      )
    }

    await next()
  }

  return { actorMiddleware, requireUserActor, adminOnlyMiddleware }
}

const defaultMiddleware = createAuthMiddleware()
export const actorMiddleware = defaultMiddleware.actorMiddleware
export const requireUserActor = defaultMiddleware.requireUserActor
export const adminOnlyMiddleware = defaultMiddleware.adminOnlyMiddleware
