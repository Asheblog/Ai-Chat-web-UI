import { randomBytes } from 'node:crypto'
import type { PrismaClient } from '@prisma/client'
import type { Actor, AnonymousActor, AuthErrorCode, JWTPayload, UserActor } from '../../types'
import { prisma as defaultPrisma } from '../../db'
import {
  AuthUtils as defaultAuthUtils,
  AUTH_TOKEN_TTL_SECONDS,
  shouldRenewAuthToken,
} from '../../utils/auth'
import { getQuotaPolicy as defaultGetQuotaPolicy } from '../settings/legacy-utils'
import type { AuthSessionService } from './auth-session-service'

const ANON_KEY_REGEX = /^[a-zA-Z0-9_-]{10,128}$/

export interface AuthContextResult {
  actor: Actor | null
  status?: number
  code?: AuthErrorCode
  error?: string
  clearAuth?: boolean
  clearRefreshAuth?: boolean
  clearAnon?: boolean
  anonCookie?: { key: string; retentionDays: number } | null
  /** 滑动续期后的新令牌；中间件负责写回 Cookie（仅用于无 sid 的旧令牌兼容） */
  authCookie?: { token: string; maxAge: number } | null
}

type AuthContextUtils = Pick<
  typeof defaultAuthUtils,
  'extractTokenFromHeader' | 'verifyToken' | 'generateToken'
> &
  Partial<Pick<typeof defaultAuthUtils, 'verifyTokenDetailed'>>

export interface AuthContextServiceDeps {
  prisma?: PrismaClient
  authUtils?: AuthContextUtils
  authSessionService?: Pick<AuthSessionService, 'isSessionActive'>
  getQuotaPolicy?: typeof defaultGetQuotaPolicy
  randomBytesFn?: typeof randomBytes
  now?: () => Date
}

export class AuthContextService {
  private prisma: PrismaClient
  private authUtils: AuthContextUtils
  private authSessionService?: Pick<AuthSessionService, 'isSessionActive'>
  private getQuotaPolicy: typeof defaultGetQuotaPolicy
  private randomBytesFn: typeof randomBytes
  private now: () => Date

  constructor(deps: AuthContextServiceDeps = {}) {
    this.prisma = deps.prisma ?? defaultPrisma
    this.authUtils = deps.authUtils ?? defaultAuthUtils
    this.authSessionService = deps.authSessionService
    this.getQuotaPolicy = deps.getQuotaPolicy ?? defaultGetQuotaPolicy
    this.randomBytesFn = deps.randomBytesFn ?? randomBytes
    this.now = deps.now ?? (() => new Date())
  }

  resolveToken(header?: string | null, cookie?: string | null) {
    return this.authUtils.extractTokenFromHeader(header ?? undefined) || cookie || null
  }

  private verifyAccessToken(
    token: string,
  ): { ok: true; payload: JWTPayload } | { ok: false; reason: 'expired' | 'invalid' } {
    if (typeof this.authUtils.verifyTokenDetailed === 'function') {
      return this.authUtils.verifyTokenDetailed(token)
    }
    const decoded = this.authUtils.verifyToken(token)
    return decoded
      ? { ok: true, payload: decoded }
      : { ok: false, reason: 'invalid' }
  }

  private async verifySessionActive(sessionId: string, userId: number): Promise<boolean> {
    if (this.authSessionService) {
      return this.authSessionService.isSessionActive(sessionId, userId)
    }
    const repo = (this.prisma as unknown as {
      authSession?: { findUnique?: (args: any) => Promise<any> }
    })?.authSession
    if (!repo || typeof repo.findUnique !== 'function') {
      // 装配层始终注入 AuthSessionService；走到这里说明 Prisma Client 未按新 schema 生成。
      // 放行带 sid 的令牌会让撤销能力静默失效，因此失败关闭（由调用方清理双 Cookie）。
      return false
    }
    const row = await repo.findUnique({
      where: { id: sessionId },
      select: {
        id: true,
        userId: true,
        revokedAt: true,
        expiresAt: true,
      },
    })
    const now = this.now()
    return Boolean(row && row.userId === userId && row.revokedAt === null && row.expiresAt > now)
  }

  async resolveActor(params: {
    authHeader?: string | null
    authCookie?: string | null
    anonCookie?: string | null
  }): Promise<AuthContextResult> {
    const token = this.resolveToken(params.authHeader, params.authCookie)

    if (token) {
      const verified = this.verifyAccessToken(token)
      if (!verified.ok) {
        if (verified.reason === 'expired') {
          return {
            actor: null,
            status: 401,
            code: 'AUTH_TOKEN_EXPIRED',
            error: 'Access token expired',
            clearAuth: true,
          }
        }
        return {
          actor: null,
          status: 401,
          code: 'AUTH_TOKEN_INVALID',
          error: 'Invalid or expired token',
          clearAuth: true,
        }
      }

      const payload = verified.payload
      const user = await this.prisma.user.findUnique({
        where: { id: payload.userId },
        select: {
          id: true,
          username: true,
          role: true,
          status: true,
          preferredModelId: true,
          preferredConnectionId: true,
          preferredModelRawId: true,
          avatarPath: true,
          personalPrompt: true,
          contextEnabled: true,
        },
      })
      if (!user) {
        return {
          actor: null,
          status: 401,
          code: 'AUTH_TOKEN_INVALID',
          error: 'User not found',
          clearAuth: true,
          clearRefreshAuth: true,
        }
      }
      if (user.status !== 'ACTIVE') {
        const isPending = user.status === 'PENDING'
        const error = isPending ? 'Account pending approval' : 'Account disabled'
        return {
          actor: null,
          status: isPending ? 423 : 403,
          code: isPending ? 'AUTH_ACCOUNT_PENDING' : 'AUTH_ACCOUNT_DISABLED',
          error,
          clearAuth: true,
          clearRefreshAuth: true,
        }
      }

      const sessionId = typeof payload.sid === 'string' && payload.sid.trim() ? payload.sid.trim() : null
      if (sessionId) {
        const sessionActive = await this.verifySessionActive(sessionId, user.id)
        if (!sessionActive) {
          return {
            actor: null,
            status: 401,
            code: 'AUTH_SESSION_REVOKED',
            error: 'Session has been revoked',
            clearAuth: true,
            clearRefreshAuth: true,
          }
        }
      }

      return {
        actor: this.buildUserActor({
          id: user.id,
          username: user.username,
          role: user.role as 'ADMIN' | 'USER',
          status: user.status as 'PENDING' | 'ACTIVE' | 'DISABLED',
          sessionId,
          preferredModel: {
            modelId: user.preferredModelId ?? null,
            connectionId: user.preferredConnectionId ?? null,
            rawId: user.preferredModelRawId ?? null,
          },
          avatarPath: user.avatarPath ?? null,
          personalPrompt: user.personalPrompt ?? null,
          contextEnabled: user.contextEnabled ?? true,
        }),
        // 带 sid 的双令牌会话通过 /api/auth/refresh 显式刷新；仅无 sid 旧令牌保留 Cookie 滑动续期兼容
        authCookie: sessionId
          ? null
          : this.renewAuthCookie(payload, {
              id: user.id,
              username: user.username,
              role: user.role,
            }),
      }
    }

    const quotaPolicy = await this.getQuotaPolicy()
    if (quotaPolicy.anonymousDailyQuota <= 0) {
      return {
        actor: null,
        status: 401,
        code: 'AUTH_TOKEN_MISSING',
        error: 'Anonymous access is disabled',
        clearAnon: true,
      }
    }

    const anonKey = this.normalizeAnonKey(params.anonCookie) ?? this.generateAnonKey()

    return {
      actor: this.buildAnonymousActor(anonKey, quotaPolicy.anonymousRetentionDays),
      anonCookie: { key: anonKey, retentionDays: quotaPolicy.anonymousRetentionDays },
    }
  }

  /**
   * 滑动续期（仅用于无 sid 的旧版 Cookie 令牌过渡兼容）：
   * 令牌剩余寿命不足半个 TTL 时重签；续签失败不阻断本次请求。
   */
  private renewAuthCookie(
    payload: JWTPayload,
    user: { id: number; username: string; role: string },
  ): { token: string; maxAge: number } | null {
    const nowSeconds = Math.floor(this.now().getTime() / 1000)
    if (!shouldRenewAuthToken(payload, nowSeconds)) return null
    try {
      const token = this.authUtils.generateToken({
        userId: user.id,
        username: user.username,
        role: user.role,
      })
      return { token, maxAge: AUTH_TOKEN_TTL_SECONDS }
    } catch (error) {
      console.error('Failed to renew auth token:', error)
      return null
    }
  }

  buildUserActor(payload: {
    id: number
    username: string
    role: 'ADMIN' | 'USER'
    status: 'PENDING' | 'ACTIVE' | 'DISABLED'
    sessionId?: string | null
    preferredModel?: { modelId: string | null; connectionId: number | null; rawId: string | null } | null
    avatarPath?: string | null
    personalPrompt?: string | null
    contextEnabled?: boolean
  }): UserActor {
    return {
      type: 'user',
      id: payload.id,
      username: payload.username,
      role: payload.role,
      status: payload.status,
      identifier: `user:${payload.id}`,
      sessionId: payload.sessionId ?? null,
      preferredModel: payload.preferredModel ?? null,
      avatarPath: payload.avatarPath ?? null,
      personalPrompt: payload.personalPrompt ?? null,
      contextEnabled: payload.contextEnabled ?? true,
    }
  }

  buildAnonymousActor(key: string, retentionDays: number): AnonymousActor {
    const expiresAt =
      retentionDays > 0 ? new Date(this.now().getTime() + retentionDays * 24 * 60 * 60 * 1000) : null
    return {
      type: 'anonymous',
      key,
      identifier: `anon:${key}`,
      expiresAt,
    }
  }

  normalizeAnonKey(key?: string | null) {
    if (!key) return null
    const trimmed = key.trim()
    if (!trimmed) return null
    if (!ANON_KEY_REGEX.test(trimmed)) return null
    return trimmed
  }

  generateAnonKey() {
    return this.randomBytesFn(24).toString('base64url')
  }
}

let authContextService = new AuthContextService()

export const setAuthContextService = (service: AuthContextService) => {
  authContextService = service
}

export { authContextService }
