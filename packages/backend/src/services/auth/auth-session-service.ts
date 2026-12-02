import type { PrismaClient } from '@prisma/client'
import type { AuthClientType, AuthSessionInfo } from '../../types'
import { prisma as defaultPrisma } from '../../db'
import {
  AuthUtils as defaultAuthUtils,
  AUTH_REFRESH_GRACE_SECONDS,
  resolveRefreshTtlSeconds as defaultResolveRefreshTtlSeconds,
} from '../../utils/auth'
import { AuthServiceError } from './auth-error'

const STALE_PRUNE_INTERVAL_MS = 60 * 60 * 1000 // 1 hour
const STALE_RETENTION_MS = 7 * 24 * 60 * 60 * 1000 // 7 days

const sanitizeOptionalString = (value: string | null | undefined, maxLength: number): string | null => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.slice(0, maxLength)
}

export const normalizeAuthClientType = (raw?: string | null): AuthClientType => {
  const normalized = (raw || '').trim().toLowerCase()
  if (normalized === 'desktop' || normalized === 'mobile' || normalized === 'web') {
    return normalized
  }
  return 'web'
}

export interface AuthSessionRecord {
  id: string
  userId: number
  clientType: string
  deviceName: string | null
  userAgent: string | null
  ipAddress: string | null
  tokenHash: string
  previousTokenHash: string | null
  previousTokenValidUntil: Date | null
  createdAt: Date
  lastUsedAt: Date
  expiresAt: Date
  revokedAt: Date | null
}

export interface AuthSessionUserRecord {
  id: number
  username: string
  role: string
  status: string
  rejectionReason: string | null
  avatarPath: string | null
  preferredModelId: string | null
  preferredConnectionId: number | null
  preferredModelRawId: string | null
  personalPrompt: string | null
  contextEnabled: boolean
}

export interface CreateAuthSessionInput {
  userId: number
  clientType: AuthClientType
  deviceName?: string | null
  userAgent?: string | null
  ipAddress?: string | null
}

export interface CreateAuthSessionResult {
  session: AuthSessionRecord
  refreshToken: string
}

export interface RefreshAuthSessionResult {
  session: AuthSessionRecord
  user: AuthSessionUserRecord
  rotatedRefreshToken?: string
  graceHit: boolean
}

export interface AuthSessionServiceDeps {
  prisma?: PrismaClient
  authUtils?: Pick<typeof defaultAuthUtils, 'generateRefreshToken' | 'hashRefreshToken'>
  now?: () => Date
  graceSeconds?: number
  resolveRefreshTtl?: (clientType: AuthClientType) => number
}

/**
 * 会话仓储的最小端口：既接受 PrismaClient，也接受 $transaction 内的事务客户端，
 * 供"改密/禁用 + 撤销会话"这类需要同事务提交的调用方复用。
 */
export type AuthSessionStore = Pick<PrismaClient, 'authSession'>

export class AuthSessionService {
  private prisma: PrismaClient
  private authUtils: Pick<typeof defaultAuthUtils, 'generateRefreshToken' | 'hashRefreshToken'>
  private now: () => Date
  private graceSeconds: number
  private resolveRefreshTtl: (clientType: AuthClientType) => number
  private lastPruneAtMs = 0

  constructor(deps: AuthSessionServiceDeps = {}) {
    this.prisma = deps.prisma ?? defaultPrisma
    this.authUtils = deps.authUtils ?? defaultAuthUtils
    this.now = deps.now ?? (() => new Date())
    this.graceSeconds = deps.graceSeconds ?? AUTH_REFRESH_GRACE_SECONDS
    this.resolveRefreshTtl = deps.resolveRefreshTtl ?? defaultResolveRefreshTtlSeconds
  }

  async createSession(input: CreateAuthSessionInput): Promise<CreateAuthSessionResult> {
    const now = this.now()
    const clientType = normalizeAuthClientType(input.clientType)
    const refreshToken = this.authUtils.generateRefreshToken()
    const tokenHash = this.authUtils.hashRefreshToken(refreshToken)
    const ttlSeconds = this.resolveRefreshTtl(clientType)
    const expiresAt = new Date(now.getTime() + ttlSeconds * 1000)

    const session = await this.prisma.authSession.create({
      data: {
        userId: input.userId,
        clientType,
        deviceName: sanitizeOptionalString(input.deviceName, 120),
        userAgent: sanitizeOptionalString(input.userAgent, 512),
        ipAddress: sanitizeOptionalString(input.ipAddress, 128),
        tokenHash,
        createdAt: now,
        lastUsedAt: now,
        expiresAt,
      },
    })

    this.triggerStalePruneIfDue(now)

    return {
      session,
      refreshToken,
    }
  }

  async refreshSession(params: { rawRefreshToken: string }): Promise<RefreshAuthSessionResult> {
    const raw = (params.rawRefreshToken || '').trim()
    if (!raw) {
      throw new AuthServiceError('Invalid refresh token', 401, undefined, 'AUTH_REFRESH_INVALID')
    }

    const hash = this.authUtils.hashRefreshToken(raw)
    const now = this.now()

    const found = await this.prisma.authSession.findFirst({
      where: {
        OR: [{ tokenHash: hash }, { previousTokenHash: hash }],
      },
      include: {
        user: {
          select: {
            id: true,
            username: true,
            role: true,
            status: true,
            rejectionReason: true,
            avatarPath: true,
            preferredModelId: true,
            preferredConnectionId: true,
            preferredModelRawId: true,
            personalPrompt: true,
            contextEnabled: true,
          },
        },
      },
    })

    if (!found) {
      throw new AuthServiceError('Invalid refresh token', 401, undefined, 'AUTH_REFRESH_INVALID')
    }

    if (found.revokedAt !== null) {
      throw new AuthServiceError('Session has been revoked', 401, undefined, 'AUTH_SESSION_REVOKED')
    }

    if (found.expiresAt <= now) {
      throw new AuthServiceError('Refresh token expired', 401, undefined, 'AUTH_REFRESH_EXPIRED')
    }

    if (!found.user) {
      await this.revokeSessionRecord(found.id, now)
      throw new AuthServiceError('Invalid refresh token', 401, undefined, 'AUTH_REFRESH_INVALID')
    }

    if (found.user.status === 'PENDING') {
      await this.revokeSessionRecord(found.id, now)
      throw new AuthServiceError(
        'Account pending approval',
        423,
        { status: found.user.status },
        'AUTH_ACCOUNT_PENDING',
      )
    }

    if (found.user.status !== 'ACTIVE') {
      await this.revokeSessionRecord(found.id, now)
      throw new AuthServiceError(
        'Account has been disabled',
        403,
        {
          status: found.user.status,
          rejectionReason: found.user.rejectionReason ?? undefined,
        },
        'AUTH_ACCOUNT_DISABLED',
      )
    }

    let currentSession: AuthSessionRecord = found
    const user: AuthSessionUserRecord = found.user

    if (currentSession.tokenHash === hash) {
      const nextRefreshToken = this.authUtils.generateRefreshToken()
      const nextHash = this.authUtils.hashRefreshToken(nextRefreshToken)
      const clientType = normalizeAuthClientType(currentSession.clientType)
      const nextExpiresAt = new Date(now.getTime() + this.resolveRefreshTtl(clientType) * 1000)
      const graceUntil =
        this.graceSeconds > 0 ? new Date(now.getTime() + this.graceSeconds * 1000) : null

      const updateResult = await this.prisma.authSession.updateMany({
        where: {
          id: currentSession.id,
          tokenHash: hash,
          revokedAt: null,
        },
        data: {
          previousTokenHash: hash,
          previousTokenValidUntil: graceUntil,
          tokenHash: nextHash,
          lastUsedAt: now,
          expiresAt: nextExpiresAt,
        },
      })

      if (updateResult.count === 1) {
        return {
          session: {
            ...currentSession,
            tokenHash: nextHash,
            previousTokenHash: hash,
            previousTokenValidUntil: graceUntil,
            lastUsedAt: now,
            expiresAt: nextExpiresAt,
          },
          user,
          rotatedRefreshToken: nextRefreshToken,
          graceHit: false,
        }
      }

      // 并发请求已抢先轮换或撤销该会话：重新读取当前状态并进入宽限期/重放检查
      const latest = await this.prisma.authSession.findUnique({
        where: { id: currentSession.id },
      })
      if (!latest) {
        throw new AuthServiceError('Invalid refresh token', 401, undefined, 'AUTH_REFRESH_INVALID')
      }
      if (latest.revokedAt !== null) {
        throw new AuthServiceError('Session has been revoked', 401, undefined, 'AUTH_SESSION_REVOKED')
      }
      if (latest.expiresAt <= now) {
        throw new AuthServiceError('Refresh token expired', 401, undefined, 'AUTH_REFRESH_EXPIRED')
      }
      currentSession = latest
    }

    if (currentSession.previousTokenHash === hash) {
      if (currentSession.previousTokenValidUntil && currentSession.previousTokenValidUntil > now) {
        return {
          session: currentSession,
          user,
          rotatedRefreshToken: undefined,
          graceHit: true,
        }
      }

      await this.revokeSessionRecord(currentSession.id, now)
      throw new AuthServiceError(
        'Refresh token reuse detected; session revoked',
        401,
        undefined,
        'AUTH_SESSION_REVOKED',
      )
    }

    await this.revokeSessionRecord(currentSession.id, now)
    throw new AuthServiceError(
      'Refresh token reuse detected; session revoked',
      401,
      undefined,
      'AUTH_SESSION_REVOKED',
    )
  }

  async revokeByRefreshToken(rawRefreshToken: string): Promise<boolean> {
    const raw = (rawRefreshToken || '').trim()
    if (!raw) return false
    const hash = this.authUtils.hashRefreshToken(raw)
    const now = this.now()
    const result = await this.prisma.authSession.updateMany({
      where: {
        revokedAt: null,
        OR: [{ tokenHash: hash }, { previousTokenHash: hash }],
      },
      data: {
        revokedAt: now,
      },
    })
    return result.count > 0
  }

  async revokeSessionById(sessionId: string, userId?: number): Promise<boolean> {
    const trimmed = (sessionId || '').trim()
    if (!trimmed) return false
    const now = this.now()
    const result = await this.prisma.authSession.updateMany({
      where: {
        id: trimmed,
        revokedAt: null,
        ...(typeof userId === 'number' ? { userId } : {}),
      },
      data: {
        revokedAt: now,
      },
    })
    return result.count > 0
  }

  async revokeAllForUser(
    userId: number,
    exceptSessionId?: string | null,
    store?: AuthSessionStore,
  ): Promise<number> {
    const db = store ?? this.prisma
    const now = this.now()
    const exceptId = exceptSessionId?.trim() || null
    const result = await db.authSession.updateMany({
      where: {
        userId,
        revokedAt: null,
        ...(exceptId ? { id: { not: exceptId } } : {}),
      },
      data: {
        revokedAt: now,
      },
    })
    return result.count
  }

  async listActiveSessions(
    userId: number,
    currentSessionId?: string | null,
  ): Promise<AuthSessionInfo[]> {
    const now = this.now()
    const rows = await this.prisma.authSession.findMany({
      where: {
        userId,
        revokedAt: null,
        expiresAt: { gt: now },
      },
      orderBy: [{ lastUsedAt: 'desc' }, { createdAt: 'desc' }],
    })

    return rows.map((row) => ({
      id: row.id,
      clientType: normalizeAuthClientType(row.clientType),
      deviceName: row.deviceName ?? null,
      userAgent: row.userAgent ?? null,
      ipAddress: row.ipAddress ?? null,
      createdAt: row.createdAt.toISOString(),
      lastUsedAt: row.lastUsedAt.toISOString(),
      expiresAt: row.expiresAt.toISOString(),
      current: Boolean(currentSessionId && row.id === currentSessionId),
    }))
  }

  async isSessionActive(sessionId: string, userId: number): Promise<boolean> {
    const trimmed = (sessionId || '').trim()
    if (!trimmed) return false
    const now = this.now()
    const row = await this.prisma.authSession.findUnique({
      where: { id: trimmed },
      select: {
        id: true,
        userId: true,
        revokedAt: true,
        expiresAt: true,
      },
    })
    return Boolean(row && row.userId === userId && row.revokedAt === null && row.expiresAt > now)
  }

  private async revokeSessionRecord(sessionId: string, now: Date): Promise<void> {
    await this.prisma.authSession.updateMany({
      where: { id: sessionId, revokedAt: null },
      data: { revokedAt: now },
    })
  }

  private triggerStalePruneIfDue(now: Date): void {
    const nowMs = now.getTime()
    if (nowMs - this.lastPruneAtMs < STALE_PRUNE_INTERVAL_MS) {
      return
    }
    this.lastPruneAtMs = nowMs

    const deleteMany = (this.prisma as unknown as {
      authSession?: { deleteMany?: (args: any) => Promise<unknown> }
    }).authSession?.deleteMany
    if (typeof deleteMany !== 'function') {
      return
    }

    const cutoff = new Date(nowMs - STALE_RETENTION_MS)
    void Promise.resolve()
      .then(() =>
        deleteMany.call(this.prisma.authSession, {
          where: {
            OR: [{ expiresAt: { lt: cutoff } }, { revokedAt: { lt: cutoff } }],
          },
        }),
      )
      .catch(() => {})
  }
}

let authSessionService = new AuthSessionService()

export const setAuthSessionService = (service: AuthSessionService) => {
  authSessionService = service
}

export { authSessionService }
