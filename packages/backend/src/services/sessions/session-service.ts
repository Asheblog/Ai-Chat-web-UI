import type { Prisma, PrismaClient } from '@prisma/client'
import type { Actor } from '../../types'
import { prisma as defaultPrisma } from '../../db'
import { ensureAnonymousSession as defaultEnsureAnonymousSession } from '../../utils/actor'
import type { ModelResolverService } from '../catalog/model-resolver-service'
import type { ArtifactService } from '../workspace/artifact-service'
import type { WorkspaceService } from '../workspace/workspace-service'
import { ChatImageService } from '../attachment/chat-image-service'
import { GeneratedImageStorage } from '../image-generation/generated-image-storage'
import { cancelAllStreamsForSession } from '../stream/stream-state'

export class SessionServiceError extends Error {
  statusCode: number

  constructor(message: string, statusCode = 400) {
    super(message)
    this.name = 'SessionServiceError'
    this.statusCode = statusCode
  }
}

export interface SessionServiceDeps {
  prisma?: PrismaClient
  ensureAnonymousSession?: typeof defaultEnsureAnonymousSession
  modelResolverService: ModelResolverService
  artifactService: ArtifactService
  workspaceService: WorkspaceService
  deleteAttachmentsForSessions?: (sessionIds: number[]) => Promise<void>
  deleteGeneratedImagesForSessions?: (sessionIds: number[]) => Promise<void>
  logger?: Pick<typeof console, 'error' | 'warn'>
}

const sessionSelect = {
  id: true,
  userId: true,
  anonymousKey: true,
  expiresAt: true,
  connectionId: true,
  modelRawId: true,
  title: true,
  createdAt: true,
  pinnedAt: true,
  reasoningEnabled: true,
  reasoningEffort: true,
  systemPrompt: true,
  knowledgeBaseIdsJson: true,
  connection: {
    select: { id: true, provider: true, baseUrl: true, prefixId: true },
  },
  messages: {
    select: {
      content: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'desc' as const },
    take: 1,
  },
  _count: {
    select: {
      messages: true,
    },
  },
} satisfies Prisma.ChatSessionSelect

const detailSelect = {
  ...sessionSelect,
  messages: {
    select: {
      id: true,
      sessionId: true,
      role: true,
      content: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' as const },
  },
} satisfies Prisma.ChatSessionSelect

const composeModelLabel = (
  rawId?: string | null,
  prefix?: string | null,
  fallback?: string | null,
): string | null => {
  const cleanRaw = (rawId || '').trim()
  const cleanPrefix = (prefix || '').trim()
  if (cleanRaw && cleanPrefix) return `${cleanPrefix}.${cleanRaw}`
  if (cleanRaw) return cleanRaw
  return fallback || null
}

const normalizeEffort = (value?: string | null) => {
  if (value === 'low' || value === 'medium' || value === 'high' || value === 'max' || value === 'xhigh') {
    return value
  }
  return null
}

const parseKnowledgeBaseIds = (value?: string | null): number[] => {
  if (!value) return []
  try {
    const parsed = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return Array.from(
      new Set(
        parsed
          .map((entry) => Number(entry))
          .filter((entry) => Number.isFinite(entry) && entry > 0)
          .map((entry) => Math.floor(entry)),
      ),
    ).slice(0, 10)
  } catch {
    return []
  }
}

const stringifyKnowledgeBaseIds = (value?: number[]): string => {
  if (!Array.isArray(value) || value.length === 0) return '[]'
  const ids = Array.from(
    new Set(
      value
        .map((entry) => Number(entry))
        .filter((entry) => Number.isFinite(entry) && entry > 0)
        .map((entry) => Math.floor(entry)),
    ),
  ).slice(0, 10)
  return JSON.stringify(ids)
}

const sessionOwnershipClause = (actor: Actor) =>
  actor.type === 'user' ? { userId: actor.id } : { anonymousKey: actor.key }

interface PaginationParams {
  page: number
  limit: number
}

type SessionListItem = Prisma.ChatSessionGetPayload<{ select: typeof sessionSelect }>
type SessionDetail = Prisma.ChatSessionGetPayload<{ select: typeof detailSelect }>

export class SessionService {
  private prisma: PrismaClient
  private ensureAnonymousSession: typeof defaultEnsureAnonymousSession
  private modelResolverService: ModelResolverService
  private artifactService: ArtifactService
  private workspaceService: WorkspaceService
  private deleteAttachmentsForSessions: (sessionIds: number[]) => Promise<void>
  private deleteGeneratedImagesForSessions: (sessionIds: number[]) => Promise<void>
  private logger: Pick<typeof console, 'error' | 'warn'>

  constructor(deps: SessionServiceDeps) {
    this.prisma = deps.prisma ?? defaultPrisma
    this.ensureAnonymousSession = deps.ensureAnonymousSession ?? defaultEnsureAnonymousSession
    this.modelResolverService = deps.modelResolverService
    this.artifactService = deps.artifactService
    this.workspaceService = deps.workspaceService
    const defaultAttachmentService = deps.deleteAttachmentsForSessions
      ? null
      : new ChatImageService({ prisma: this.prisma })
    const defaultGeneratedImageStorage = deps.deleteGeneratedImagesForSessions
      ? null
      : new GeneratedImageStorage({ prisma: this.prisma })
    this.deleteAttachmentsForSessions =
      deps.deleteAttachmentsForSessions ??
      ((sessionIds) => defaultAttachmentService!.deleteForSessions(sessionIds))
    this.deleteGeneratedImagesForSessions =
      deps.deleteGeneratedImagesForSessions ??
      ((sessionIds) => defaultGeneratedImageStorage!.deleteForSessions(sessionIds))
    this.logger = deps.logger ?? console
  }

  async listSessions(actor: Actor, pagination: PaginationParams) {
    const { page, limit } = this.normalizePagination(pagination)
    const where = sessionOwnershipClause(actor)
    const [sessions, total] = await Promise.all([
      this.prisma.chatSession.findMany({
        where,
        select: sessionSelect,
        orderBy: [{ pinnedAt: 'desc' }, { createdAt: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
      this.prisma.chatSession.count({ where }),
    ])

    return {
      sessions: sessions.map((s) => {
        const { knowledgeBaseIdsJson, messages, ...rest } = s
        return {
          ...rest,
          knowledgeBaseIds: parseKnowledgeBaseIds(knowledgeBaseIdsJson),
          reasoningEffort: normalizeEffort(rest.reasoningEffort),
          modelLabel: composeModelLabel(rest.modelRawId, rest.connection?.prefixId || null) || undefined,
          lastMessagePreview: messages?.[0]?.content?.slice(0, 240) || null,
          lastMessageAt: messages?.[0]?.createdAt?.toISOString?.() || null,
        }
      }),
      pagination: {
        page,
        limit,
        total,
        totalPages: Math.ceil(total / limit),
      },
    }
  }

  async createSession(
    actor: Actor,
    payload: {
      modelId: string
      title?: string
      connectionId?: number
      rawId?: string
      reasoningEnabled?: boolean
      reasoningEffort?: string
      systemPrompt?: string | null
      knowledgeBaseIds?: number[]
    },
  ) {
    const resolution = await this.resolveModelSelection(actor, payload)

    const anonymousContext =
      actor.type === 'anonymous' ? await this.ensureAnonymousSession(actor) : null

    const session = await this.prisma.chatSession.create({
      data: {
        ...(actor.type === 'user' ? { userId: actor.id } : {}),
        ...(actor.type === 'anonymous'
          ? {
              anonymousKey: anonymousContext?.anonymousKey ?? actor.key,
              expiresAt: anonymousContext?.expiresAt ?? null,
            }
          : {}),
        connectionId: resolution.connection.id,
        modelRawId: resolution.rawModelId,
        title: payload.title || 'New Chat',
        reasoningEnabled: payload.reasoningEnabled,
        reasoningEffort: payload.reasoningEffort,
        systemPrompt: payload.systemPrompt,
        knowledgeBaseIdsJson: stringifyKnowledgeBaseIds(payload.knowledgeBaseIds),
      },
      select: sessionSelect,
    })

    if (actor.type === 'user') {
      await this.persistPreferredModel(actor.id, payload.modelId, resolution).catch((error) => {
        this.logger.warn?.('Failed to persist preferred model on session create', {
          userId: actor.id,
          error,
        })
      })
    }

    const { knowledgeBaseIdsJson, ...rest } = session
    return {
      ...rest,
      knowledgeBaseIds: parseKnowledgeBaseIds(knowledgeBaseIdsJson),
      modelLabel:
        payload.modelId || composeModelLabel(rest.modelRawId, rest.connection?.prefixId || null),
    }
  }

  async getSession(actor: Actor, sessionId: number) {
    const session = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, ...sessionOwnershipClause(actor) },
      select: detailSelect,
    })

    if (!session) {
      throw new SessionServiceError('Chat session not found', 404)
    }

    const { knowledgeBaseIdsJson, ...rest } = session
    return {
      ...rest,
      knowledgeBaseIds: parseKnowledgeBaseIds(knowledgeBaseIdsJson),
      modelLabel: composeModelLabel(rest.modelRawId, rest.connection?.prefixId || null),
    }
  }

  async updateSession(
    actor: Actor,
    sessionId: number,
    updates: {
      title?: string
      pinned?: boolean
      reasoningEnabled?: boolean
      reasoningEffort?: string | null
      systemPrompt?: string | null
      knowledgeBaseIds?: number[]
    },
  ) {
    const existing = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, ...sessionOwnershipClause(actor) },
    })

    if (!existing) {
      throw new SessionServiceError('Chat session not found', 404)
    }

    const updated = await this.prisma.chatSession.update({
      where: { id: sessionId },
      data: {
        ...(typeof updates.title === 'string' ? { title: updates.title } : {}),
        ...(Object.prototype.hasOwnProperty.call(updates, 'pinned')
          ? { pinnedAt: updates.pinned ? new Date() : null }
          : {}),
        ...(typeof updates.reasoningEnabled === 'boolean'
          ? { reasoningEnabled: updates.reasoningEnabled }
          : {}),
        ...(typeof updates.reasoningEffort === 'string' || updates.reasoningEffort === null
          ? { reasoningEffort: updates.reasoningEffort }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(updates, 'systemPrompt')
          ? { systemPrompt: updates.systemPrompt ?? null }
          : {}),
        ...(Object.prototype.hasOwnProperty.call(updates, 'knowledgeBaseIds')
          ? { knowledgeBaseIdsJson: stringifyKnowledgeBaseIds(updates.knowledgeBaseIds) }
          : {}),
      },
      select: sessionSelect,
    })

    const { knowledgeBaseIdsJson, ...rest } = updated
    return {
      ...rest,
      knowledgeBaseIds: parseKnowledgeBaseIds(knowledgeBaseIdsJson),
    }
  }

  async switchSessionModel(
    actor: Actor,
    sessionId: number,
    payload: { modelId: string; connectionId?: number; rawId?: string },
  ) {
    const existing = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, ...sessionOwnershipClause(actor) },
    })

    if (!existing) {
      throw new SessionServiceError('Chat session not found', 404)
    }

    const resolution = await this.resolveModelSelection(actor, payload)

    const updated = await this.prisma.chatSession.update({
      where: { id: sessionId },
      data: {
        connectionId: resolution.connection.id,
        modelRawId: resolution.rawModelId,
      },
      select: sessionSelect,
    })

    if (actor.type === 'user') {
      await this.persistPreferredModel(actor.id, payload.modelId, resolution).catch((error) => {
        this.logger.warn?.('Failed to persist preferred model on switch', {
          userId: actor.id,
          error,
        })
      })
    }

    const { knowledgeBaseIdsJson, ...rest } = updated
    return {
      ...rest,
      knowledgeBaseIds: parseKnowledgeBaseIds(knowledgeBaseIdsJson),
      modelLabel: payload.modelId,
    }
  }

  async deleteSession(actor: Actor, sessionId: number) {
    const existing = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, ...sessionOwnershipClause(actor) },
    })
    if (!existing) {
      throw new SessionServiceError('Chat session not found', 404)
    }
    // Cancel any active streams for this session before deleting
    cancelAllStreamsForSession(sessionId)
    try {
      await this.artifactService.cleanupArtifactsBySession(sessionId)
      await this.workspaceService.destroyWorkspace(sessionId)
    } catch (error) {
      this.logger.error?.('Failed to cleanup workspace on session delete', {
        sessionId,
        error: error instanceof Error ? error.message : error,
      })
      throw new SessionServiceError('Failed to cleanup workspace', 500)
    }
    await this.cleanupSessionMedia([sessionId])
    await this.prisma.chatSession.delete({ where: { id: sessionId } })
  }

  async deleteSessions(actor: Actor, excludePinned: boolean) {
    const where = {
      ...sessionOwnershipClause(actor),
      ...(excludePinned ? { pinnedAt: null } : {}),
    }
    const sessions = await this.prisma.chatSession.findMany({
      where,
      select: { id: true },
    })

    let deletedCount = 0
    let failedCount = 0

    for (const { id } of sessions) {
      try {
        // Cancel any active streams for this session before deleting
        cancelAllStreamsForSession(id)
        try {
          await this.artifactService.cleanupArtifactsBySession(id)
          await this.workspaceService.destroyWorkspace(id)
        } catch (error) {
          this.logger.error?.('Failed to cleanup workspace on batch delete', {
            sessionId: id,
            error: error instanceof Error ? error.message : error,
          })
        }
        await this.cleanupSessionMedia([id])
        await this.prisma.chatSession.delete({ where: { id } })
        deletedCount++
      } catch (error) {
        this.logger.error?.('Failed to delete session in batch', {
          sessionId: id,
          error: error instanceof Error ? error.message : error,
        })
        failedCount++
      }
    }

    return { deletedCount, failedCount }
  }

  async clearSessionMessages(actor: Actor, sessionId: number) {
    const existing = await this.prisma.chatSession.findFirst({
      where: { id: sessionId, ...sessionOwnershipClause(actor) },
    })
    if (!existing) {
      throw new SessionServiceError('Chat session not found', 404)
    }
    await this.cleanupSessionMedia([sessionId])
    await this.prisma.message.deleteMany({ where: { sessionId } })
  }

  private async cleanupSessionMedia(sessionIds: number[]) {
    if (!sessionIds.length) return
    const results = await Promise.allSettled([
      this.deleteAttachmentsForSessions(sessionIds),
      this.deleteGeneratedImagesForSessions(sessionIds),
    ])
    for (const result of results) {
      if (result.status === 'rejected') {
        this.logger.warn?.('Failed to cleanup session media files', {
          sessionIds,
          error: result.reason instanceof Error ? result.reason.message : result.reason,
        })
      }
    }
  }

  private normalizePagination(pagination: PaginationParams): PaginationParams {
    const page = Number.isFinite(pagination.page) && pagination.page > 0 ? Math.floor(pagination.page) : 1
    const limit =
      Number.isFinite(pagination.limit) && pagination.limit > 0 ? Math.min(Math.floor(pagination.limit), 200) : 20
    return { page, limit }
  }

  private async persistPreferredModel(
    userId: number,
    modelId: string,
    resolution: { connection: { id: number }; rawModelId: string },
  ) {
    await this.prisma.user.update({
      where: { id: userId },
      data: {
        preferredModelId: modelId,
        preferredConnectionId: resolution.connection.id,
        preferredModelRawId: resolution.rawModelId,
      },
    })
  }

  private async resolveModelSelection(
    actor: Actor,
    payload: {
      modelId: string
      connectionId?: number
      rawId?: string
    },
  ): Promise<{ connection: { id: number }; rawModelId: string }> {
    const resolution = await this.modelResolverService.resolveModelForRequest({
      actor,
      userId: actor.type === 'user' ? actor.id : null,
      modelId: payload.modelId,
      connectionId: payload.connectionId,
      rawId: payload.rawId,
    })

    if (!resolution) {
      if (payload.connectionId) {
        throw new SessionServiceError('Invalid connectionId for current user', 400)
      }
      throw new SessionServiceError('Model not found in connections', 400)
    }

    return resolution
  }
}
