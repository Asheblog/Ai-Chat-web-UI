import type { PrismaClient } from '@prisma/client'
import type {
  Actor,
  ActorContext,
  AuthClientType,
  AuthSessionInfo,
  ModelPreference,
  UsageQuotaSnapshot,
} from '../../types'
import { prisma as defaultPrisma } from '../../db'
import {
  AUTH_ACCESS_TTL_SECONDS,
  AuthUtils as defaultAuthUtils,
} from '../../utils/auth'
import {
  determineProfileImageBaseUrl as defaultDetermineProfileImageBaseUrl,
  resolveProfileImageUrl as defaultResolveProfileImageUrl,
} from '../../utils/profile-images'
import { inspectActorQuota as defaultInspectActorQuota } from '../quota/legacy-utils'
import { AuthServiceError } from './auth-error'
import { AuthSessionService, normalizeAuthClientType } from './auth-session-service'

export { AuthServiceError } from './auth-error'

export interface AuthServiceDeps {
  prisma?: PrismaClient
  authUtils?: Pick<
    typeof defaultAuthUtils,
    'validateUsername' | 'validatePassword' | 'hashPassword' | 'verifyPassword' | 'generateToken'
  > &
    Partial<Pick<typeof defaultAuthUtils, 'verifyTokenIgnoringExpiration'>>
  authSessionService?: AuthSessionService
  inspectActorQuota?: typeof defaultInspectActorQuota
  determineProfileImageBaseUrl?: typeof defaultDetermineProfileImageBaseUrl
  resolveProfileImageUrl?: typeof defaultResolveProfileImageUrl
  now?: () => Date
}

type AuthServiceUtils = Pick<
  typeof defaultAuthUtils,
  'validateUsername' | 'validatePassword' | 'hashPassword' | 'verifyPassword' | 'generateToken'
> &
  Partial<Pick<typeof defaultAuthUtils, 'verifyTokenIgnoringExpiration'>>

type SimpleUser = {
  id: number
  username: string
  role: 'ADMIN' | 'USER'
  status: 'PENDING' | 'ACTIVE' | 'DISABLED'
  avatarPath?: string | null
  avatarUrl?: string | null
  preferredModelId?: string | null
  preferredConnectionId?: number | null
  preferredModelRawId?: string | null
  preferredModel?: ModelPreference | null
  personalPrompt?: string | null
  contextEnabled?: boolean
}

export interface RegisterResult {
  user: SimpleUser
  token?: string
  accessExpiresAt?: string
  refreshToken?: string
  refreshExpiresAt?: string
  sessionId?: string
  clientType?: AuthClientType
}

export interface LoginResult {
  user: SimpleUser
  token: string
  quota?: UsageQuotaSnapshot | null
  accessExpiresAt?: string
  refreshToken?: string
  refreshExpiresAt?: string
  sessionId?: string
  clientType?: AuthClientType
}

export interface RefreshResult {
  user: SimpleUser
  token: string
  accessExpiresAt: string
  refreshToken?: string
  refreshExpiresAt: string
  sessionId: string
  clientType: AuthClientType
  graceHit: boolean
}

export interface ActorContextResult {
  actor: Actor
  quota: UsageQuotaSnapshot | null
  user: ActorContext['user'] | null
  preferredModel: ModelPreference | null
  assistantAvatarUrl: string | null
}

export class AuthService {
  private prisma: PrismaClient
  private authUtils: AuthServiceUtils
  private authSessionService: AuthSessionService
  private hasInjectedSessionService: boolean
  private inspectActorQuota: typeof defaultInspectActorQuota
  private determineProfileImageBaseUrl: typeof defaultDetermineProfileImageBaseUrl
  private resolveProfileImageUrl: typeof defaultResolveProfileImageUrl
  private now: () => Date

  constructor(deps: AuthServiceDeps = {}) {
    this.prisma = deps.prisma ?? defaultPrisma
    this.authUtils = deps.authUtils ?? defaultAuthUtils
    this.now = deps.now ?? (() => new Date())
    this.hasInjectedSessionService = Boolean(deps.authSessionService)
    this.authSessionService =
      deps.authSessionService ??
      new AuthSessionService({
        prisma: this.prisma,
        now: this.now,
      })
    this.inspectActorQuota = deps.inspectActorQuota ?? defaultInspectActorQuota
    this.determineProfileImageBaseUrl =
      deps.determineProfileImageBaseUrl ?? defaultDetermineProfileImageBaseUrl
    this.resolveProfileImageUrl = deps.resolveProfileImageUrl ?? defaultResolveProfileImageUrl
  }

  private canUseSessionStore(): boolean {
    if (this.hasInjectedSessionService) return true
    const repo = (this.prisma as unknown as { authSession?: { create?: unknown } })?.authSession
    return Boolean(repo && typeof repo.create === 'function')
  }

  async register(payload: {
    username: string
    password: string
    clientType?: AuthClientType
    deviceName?: string | null
    userAgent?: string | null
    ipAddress?: string | null
  }): Promise<RegisterResult> {
    const username = (payload.username || '').trim()
    if (!this.authUtils.validateUsername(username)) {
      throw new AuthServiceError(
        'Username must be 3-20 characters, letters, numbers, and underscores only',
        400,
      )
    }
    if (!this.authUtils.validatePassword(payload.password || '')) {
      throw new AuthServiceError(
        'Password must be at least 8 characters with letters and numbers',
        400,
      )
    }

    const existingCount = await this.prisma.user.count()
    if (existingCount > 0) {
      const registrationSetting = await this.prisma.systemSetting.findUnique({
        where: { key: 'registration_enabled' },
        select: { value: true },
      })
      const registrationEnabled = registrationSetting?.value !== 'false'
      if (!registrationEnabled) {
        throw new AuthServiceError('Registration is currently disabled', 403)
      }
    }

    const occupied = await this.prisma.user.findUnique({
      where: { username },
      select: { id: true },
    })
    if (occupied) {
      throw new AuthServiceError('Username already exists', 409)
    }

    const role = existingCount === 0 ? 'ADMIN' : 'USER'
    const status = existingCount === 0 ? 'ACTIVE' : 'PENDING'
    const now = this.now()
    const hashedPassword = await this.authUtils.hashPassword(payload.password)

    const user = await this.prisma.user.create({
      data: {
        username,
        hashedPassword,
        role,
        status,
        approvedAt: status === 'ACTIVE' ? now : null,
      },
      select: {
        id: true,
        username: true,
        role: true,
        status: true,
        avatarPath: true,
        personalPrompt: true,
        contextEnabled: true,
      },
    })

    const summaryUser: SimpleUser = {
      id: user.id,
      username: user.username,
      role: user.role as 'ADMIN' | 'USER',
      status: user.status as 'PENDING' | 'ACTIVE' | 'DISABLED',
      avatarPath: user.avatarPath ?? null,
      personalPrompt: user.personalPrompt ?? null,
      contextEnabled: user.contextEnabled ?? true,
    }

    if (status !== 'ACTIVE') {
      return { user: summaryUser }
    }

    const clientType = normalizeAuthClientType(payload.clientType)
    if (this.canUseSessionStore()) {
      const created = await this.authSessionService.createSession({
        userId: user.id,
        clientType,
        deviceName: payload.deviceName ?? null,
        userAgent: payload.userAgent ?? null,
        ipAddress: payload.ipAddress ?? null,
      })
      const token = this.authUtils.generateToken({
        userId: user.id,
        username: user.username,
        role: user.role,
        sid: created.session.id,
      })
      const accessExpiresAt = new Date(
        this.now().getTime() + AUTH_ACCESS_TTL_SECONDS * 1000,
      ).toISOString()

      return {
        user: summaryUser,
        token,
        accessExpiresAt,
        refreshToken: created.refreshToken,
        refreshExpiresAt: created.session.expiresAt.toISOString(),
        sessionId: created.session.id,
        clientType,
      }
    }

    const token = this.authUtils.generateToken({
      userId: user.id,
      username: user.username,
      role: user.role,
    })

    return {
      user: summaryUser,
      token,
    }
  }

  async login(payload: {
    username: string
    password: string
    request: Request
    clientType?: AuthClientType
    deviceName?: string | null
    userAgent?: string | null
    ipAddress?: string | null
  }): Promise<LoginResult> {
    const { username, password } = payload
    const user = await this.prisma.user.findUnique({
      where: { username },
      select: {
        id: true,
        username: true,
        hashedPassword: true,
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
    })

    if (!user) {
      throw new AuthServiceError(
        'Invalid username or password',
        401,
        undefined,
        'AUTH_INVALID_CREDENTIALS',
      )
    }

    const isValidPassword = await this.authUtils.verifyPassword(password, user.hashedPassword)
    if (!isValidPassword) {
      throw new AuthServiceError(
        'Invalid username or password',
        401,
        undefined,
        'AUTH_INVALID_CREDENTIALS',
      )
    }

    if (user.status !== 'ACTIVE') {
      const locked = user.status === 'PENDING'
      const reason = locked ? 'Account pending approval' : 'Account has been disabled'
      throw new AuthServiceError(
        reason,
        locked ? 423 : 403,
        {
          status: user.status,
          rejectionReason: user.rejectionReason ?? undefined,
        },
        locked ? 'AUTH_ACCOUNT_PENDING' : 'AUTH_ACCOUNT_DISABLED',
      )
    }

    const avatarUrl = this.buildAvatarUrl(user.avatarPath ?? null, payload.request)

    const summaryUser: SimpleUser = {
      id: user.id,
      username: user.username,
      role: user.role as 'ADMIN' | 'USER',
      status: user.status as 'PENDING' | 'ACTIVE' | 'DISABLED',
      avatarPath: user.avatarPath ?? null,
      avatarUrl,
      preferredModelId: user.preferredModelId ?? null,
      preferredConnectionId: user.preferredConnectionId ?? null,
      preferredModelRawId: user.preferredModelRawId ?? null,
      preferredModel: {
        modelId: user.preferredModelId ?? null,
        connectionId: user.preferredConnectionId ?? null,
        rawId: user.preferredModelRawId ?? null,
      },
      personalPrompt: user.personalPrompt ?? null,
      contextEnabled: user.contextEnabled ?? true,
    }

    const quota = await this.inspectActorQuota({
      type: 'user',
      id: user.id,
      username: user.username,
      role: summaryUser.role,
      status: summaryUser.status,
      identifier: `user:${user.id}`,
    })

    const clientType = normalizeAuthClientType(payload.clientType)
    if (this.canUseSessionStore()) {
      const created = await this.authSessionService.createSession({
        userId: user.id,
        clientType,
        deviceName: payload.deviceName ?? null,
        userAgent: payload.userAgent ?? null,
        ipAddress: payload.ipAddress ?? null,
      })
      const token = this.authUtils.generateToken({
        userId: user.id,
        username: user.username,
        role: user.role,
        sid: created.session.id,
      })
      const accessExpiresAt = new Date(
        this.now().getTime() + AUTH_ACCESS_TTL_SECONDS * 1000,
      ).toISOString()

      return {
        user: { ...summaryUser },
        token,
        quota,
        accessExpiresAt,
        refreshToken: created.refreshToken,
        refreshExpiresAt: created.session.expiresAt.toISOString(),
        sessionId: created.session.id,
        clientType,
      }
    }

    const token = this.authUtils.generateToken({
      userId: user.id,
      username: user.username,
      role: user.role,
    })

    return {
      user: { ...summaryUser },
      token,
      quota,
    }
  }

  async refresh(params: { rawRefreshToken: string; request: Request }): Promise<RefreshResult> {
    const refreshed = await this.authSessionService.refreshSession({
      rawRefreshToken: params.rawRefreshToken,
    })

    const token = this.authUtils.generateToken({
      userId: refreshed.user.id,
      username: refreshed.user.username,
      role: refreshed.user.role,
      sid: refreshed.session.id,
    })
    const accessExpiresAt = new Date(
      this.now().getTime() + AUTH_ACCESS_TTL_SECONDS * 1000,
    ).toISOString()
    const avatarUrl = this.buildAvatarUrl(refreshed.user.avatarPath ?? null, params.request)

    return {
      user: {
        id: refreshed.user.id,
        username: refreshed.user.username,
        role: refreshed.user.role as 'ADMIN' | 'USER',
        status: refreshed.user.status as 'PENDING' | 'ACTIVE' | 'DISABLED',
        avatarPath: refreshed.user.avatarPath ?? null,
        avatarUrl,
        preferredModelId: refreshed.user.preferredModelId ?? null,
        preferredConnectionId: refreshed.user.preferredConnectionId ?? null,
        preferredModelRawId: refreshed.user.preferredModelRawId ?? null,
        preferredModel: {
          modelId: refreshed.user.preferredModelId ?? null,
          connectionId: refreshed.user.preferredConnectionId ?? null,
          rawId: refreshed.user.preferredModelRawId ?? null,
        },
        personalPrompt: refreshed.user.personalPrompt ?? null,
        contextEnabled: refreshed.user.contextEnabled ?? true,
      },
      token,
      accessExpiresAt,
      refreshToken: refreshed.rotatedRefreshToken,
      refreshExpiresAt: refreshed.session.expiresAt.toISOString(),
      sessionId: refreshed.session.id,
      clientType: normalizeAuthClientType(refreshed.session.clientType),
      graceHit: refreshed.graceHit,
    }
  }

  async logout(params: {
    rawRefreshToken?: string | null
    accessToken?: string | null
  }): Promise<void> {
    if (!this.canUseSessionStore()) return

    if (params.rawRefreshToken) {
      await this.authSessionService.revokeByRefreshToken(params.rawRefreshToken)
    }

    if (params.accessToken) {
      const verifyIgnoring =
        this.authUtils.verifyTokenIgnoringExpiration ??
        defaultAuthUtils.verifyTokenIgnoringExpiration
      const payload = verifyIgnoring(params.accessToken)
      if (payload?.sid && typeof payload.userId === 'number') {
        await this.authSessionService.revokeSessionById(payload.sid, payload.userId)
      }
    }
  }

  async resolveActorContext(actor: Actor, request: Request): Promise<ActorContextResult> {
    const quota = await this.inspectActorQuota(actor)
    let profile: SimpleUser | null = null
    let preferredModel: ModelPreference | null = null
    const actorPayload: Actor =
      actor.type === 'user'
        ? {
            ...actor,
            avatarUrl: this.buildAvatarUrl(actor.avatarPath ?? null, request),
          }
        : actor

    if (actor.type === 'user') {
      const user = await this.prisma.user.findUnique({
        where: { id: actor.id },
        select: {
          id: true,
          username: true,
          role: true,
          status: true,
          createdAt: true,
          preferredModelId: true,
          preferredConnectionId: true,
          preferredModelRawId: true,
          avatarPath: true,
          personalPrompt: true,
          contextEnabled: true,
        },
      })
      if (user) {
        profile = {
          id: user.id,
          username: user.username,
          role: user.role as 'ADMIN' | 'USER',
          status: user.status as 'PENDING' | 'ACTIVE' | 'DISABLED',
          avatarUrl: this.buildAvatarUrl(user.avatarPath ?? null, request),
          preferredModelId: user.preferredModelId ?? null,
          preferredConnectionId: user.preferredConnectionId ?? null,
          preferredModelRawId: user.preferredModelRawId ?? null,
          personalPrompt: user.personalPrompt ?? null,
          contextEnabled: user.contextEnabled ?? true,
        }
        preferredModel = {
          modelId: user.preferredModelId ?? null,
          connectionId: user.preferredConnectionId ?? null,
          rawId: user.preferredModelRawId ?? null,
        }
      }
    }

    return {
      actor: actorPayload,
      quota,
      user: profile
        ? {
            id: profile.id,
            username: profile.username,
            role: profile.role,
            status: profile.status,
            createdAt: await this.resolveUserCreatedAt(profile.id),
            avatarUrl: profile.avatarUrl ?? null,
            personalPrompt: profile.personalPrompt ?? null,
            contextEnabled: profile.contextEnabled ?? true,
          }
        : null,
      preferredModel,
      assistantAvatarUrl: null,
    }
  }

  async updatePassword(params: {
    userId: number
    currentPassword: string
    newPassword: string
    currentSessionId?: string | null
  }) {
    if (!this.authUtils.validatePassword(params.newPassword)) {
      throw new AuthServiceError(
        'New password must be at least 8 characters with letters and numbers',
        400,
      )
    }

    const user = await this.prisma.user.findUnique({
      where: { id: params.userId },
      select: { id: true, username: true, role: true, status: true, hashedPassword: true },
    })
    if (!user) {
      throw new AuthServiceError('User not found', 404)
    }

    const isValidCurrentPassword = await this.authUtils.verifyPassword(
      params.currentPassword,
      user.hashedPassword,
    )
    if (!isValidCurrentPassword) {
      throw new AuthServiceError(
        'Current password is incorrect',
        400,
        undefined,
        'AUTH_PASSWORD_INCORRECT',
      )
    }

    const hashedNewPassword = await this.authUtils.hashPassword(params.newPassword)
    const revokeOtherSessions = this.canUseSessionStore()
    // 改密与撤销其他设备会话必须同事务提交：撤销失败时不能留下"密码已改、旧会话仍有效"。
    await this.prisma.$transaction(async (tx) => {
      await tx.user.update({
        where: { id: params.userId },
        data: { hashedPassword: hashedNewPassword },
      })
      if (revokeOtherSessions) {
        await this.authSessionService.revokeAllForUser(
          params.userId,
          params.currentSessionId ?? null,
          tx,
        )
      }
    })

    return {
      user: {
        id: user.id,
        username: user.username,
        role: user.role as 'ADMIN' | 'USER',
        status: user.status as 'PENDING' | 'ACTIVE' | 'DISABLED',
      },
    }
  }

  async listSessions(
    userId: number,
    currentSessionId?: string | null,
  ): Promise<AuthSessionInfo[]> {
    return this.authSessionService.listActiveSessions(userId, currentSessionId ?? null)
  }

  async revokeSession(userId: number, sessionId: string): Promise<boolean> {
    return this.authSessionService.revokeSessionById(sessionId, userId)
  }

  async revokeOtherSessions(
    userId: number,
    currentSessionId?: string | null,
  ): Promise<number> {
    return this.authSessionService.revokeAllForUser(userId, currentSessionId ?? null)
  }

  private buildAvatarUrl(avatarPath: string | null | undefined, request: Request) {
    return (
      this.resolveProfileImageUrl(
        avatarPath ?? null,
        this.determineProfileImageBaseUrl({ request }),
      ) ?? null
    )
  }

  private async resolveUserCreatedAt(userId: number): Promise<Date> {
    const record = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { createdAt: true },
    })
    return record?.createdAt ?? new Date()
  }
}

let authService = new AuthService()

export const setAuthService = (service: AuthService) => {
  authService = service
}

export { authService }
