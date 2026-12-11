import type { PrismaClient } from '@prisma/client'
import type { z } from 'zod'
import { prisma as defaultPrisma } from '../../../db'
import type { UsageQuotaSnapshot } from '../../../types'
import { BackendLogger as log } from '../../../utils/logger'
import type { TaskTraceRecorder } from '../../../utils/task-trace'
import { redactHeadersForTrace, summarizeBodyForTrace } from '../../../utils/trace-helpers'
import { truncateString } from '../../../utils/task-trace'
import { parseApiError } from '../../../utils/api-error-parser'
import { readGoogleGenaiCandidate } from '../../../utils/chat-provider'
import type { ProviderChatCompletionResponse } from '../chat-common'
import { sendMessageSchema } from '../chat-common'
import { extractReasoningFromResponsesResponse, extractTextFromResponsesResponse } from '../../../utils/openai-responses'
import type { UsageStats } from '@aichat/shared/chat-stream-contract'
import { buildUsage as buildSharedUsage } from '../../../agent-runtime/stream-utils'
import {
  type ChatRequestBuilder,
  type PreparedChatRequest,
} from '../../../agent-runtime/chat-request-builder'
import type { ProviderRequester } from '../../../agent-runtime/provider-requester'
import type {
  PreStreamHistorySnapshot,
  SystemSettingsMap,
} from '../../../services/chat/request-context'
import type { SessionWithConnection, SessionWithResolvedConnection } from '../../../services/chat/chat-service'

type SendMessagePayload = z.infer<typeof sendMessageSchema>

type ChatSessionWithConnection = SessionWithConnection
type ChatSessionWithResolvedConnection = SessionWithResolvedConnection

interface NonStreamChatRequest {
  session: ChatSessionWithResolvedConnection
  payload: SendMessagePayload
  content: string
  images?: Array<{ data: string; mime: string }>
  quotaSnapshot: UsageQuotaSnapshot | null
  traceRecorder?: TaskTraceRecorder | null
  personalPrompt?: string | null
  /** 上下文开关的解析结果（由调用方用 resolveContextEnabled 解析） */
  contextEnabled?: boolean
  historyUpperBound?: Date | null
  systemSettings?: SystemSettingsMap | null
  historySnapshot?: PreStreamHistorySnapshot | null
  /** 当前轮刚入库的用户消息 id：历史上下文按 id 精确排除，不按文案比对 */
  currentUserMessageId?: number | null
}

export interface NonStreamChatResult {
  content: string
  usage: UsageStats & {
    prompt_tokens: number
    completion_tokens: number
    total_tokens: number
    context_limit: number
    context_remaining: number
  }
  quotaSnapshot: UsageQuotaSnapshot | null
}

export class ChatCompletionServiceError extends Error {
  statusCode: number

  constructor(message: string, statusCode = 500) {
    super(message)
    this.name = 'ChatCompletionServiceError'
    this.statusCode = statusCode
  }
}

export interface NonStreamChatServiceDeps {
  prisma?: PrismaClient
  now?: () => Date
  requestBuilder: ChatRequestBuilder
  requester: ProviderRequester
}

export class NonStreamChatService {
  private prisma: PrismaClient
  private now: () => Date
  private requestBuilder: ChatRequestBuilder
  private requester: ProviderRequester

  constructor(deps: NonStreamChatServiceDeps) {
    this.prisma = deps.prisma ?? defaultPrisma
    this.now = deps.now ?? (() => new Date())
    this.requestBuilder = deps.requestBuilder
    this.requester = deps.requester
  }

  async execute(request: NonStreamChatRequest): Promise<NonStreamChatResult> {
    const {
      session,
      payload,
      content,
      images = [],
      quotaSnapshot,
      traceRecorder,
      personalPrompt,
      contextEnabled,
      historyUpperBound,
      systemSettings,
      historySnapshot,
      currentUserMessageId,
    } = request
    const prepared = await this.requestBuilder.prepare({
      session,
      payload,
      content,
      images,
      mode: 'completion',
      personalPrompt,
      contextEnabled,
      historyUpperBound: historyUpperBound ?? null,
      systemSettings,
      historySnapshot,
      currentUserMessageId: currentUserMessageId ?? null,
    })

    const response = await this.performProviderRequest({
      sessionId: session.id,
      providerRequest: prepared.providerRequest,
      traceRecorder,
    })

    if (!response.ok) {
      const errorText = await response.text().catch(() => '')
      traceRecorder?.log('http:provider_error_body', {
        route: '/api/chat/completion',
        provider: prepared.providerRequest.providerLabel,
        sessionId: session.id,
        status: response.status,
        statusText: response.statusText,
        headers: redactHeadersForTrace(response.headers),
        bodyPreview: truncateString(errorText, 500),
      })
      // 解析上游错误并生成友好的错误消息
      const parsedError = parseApiError({
        status: response.status,
        message: errorText,
        error: errorText
      });
      const friendlyMessage = parsedError.suggestion
        ? `${parsedError.message}。${parsedError.suggestion}`
        : parsedError.message;
      throw new ChatCompletionServiceError(friendlyMessage, 502)
    }

    const json = (await response.json()) as any

    traceRecorder?.log('http:provider_response_parsed', {
      route: '/api/chat/completion',
      provider: prepared.providerRequest.providerLabel,
      sessionId: session.id,
      url: prepared.providerRequest.url,
      status: response.status,
      body: summarizeBodyForTrace(json),
    })

    const providerLabel = prepared.providerRequest.providerLabel
    const gemini = providerLabel === 'google_genai' ? readGoogleGenaiCandidate(json) : null
    const text =
      gemini ? gemini.text : providerLabel === 'openai_responses'
        ? extractTextFromResponsesResponse(json)
        : (json?.choices?.[0]?.message?.content || '')
    const fallbackReasoning =
      gemini ? gemini.reasoning : providerLabel === 'openai_responses'
        ? (extractReasoningFromResponsesResponse(json) ?? undefined)
        : (json?.choices?.[0]?.message?.reasoning_content || undefined)

    const usage = this.buildUsage(gemini ? { usage: gemini.usage } : json, {
      promptTokens: prepared.promptTokens,
      contextLimit: prepared.contextLimit,
      contextRemaining: prepared.contextRemaining,
    })

    const sessionStillExists = await this.sessionExists(session.id)
    let assistantId: number | null = null
    if (text && sessionStillExists) {
      assistantId = await this.persistAssistantMessage({
        sessionId: session.id,
        content: text,
        reasoning: fallbackReasoning,
        saveReasoning: this.shouldSaveReasoning(payload),
      })
    } else if (text && !sessionStillExists) {
      log.warn('Skip persisting assistant message because session no longer exists', {
        sessionId: session.id,
      })
    }

    if (sessionStillExists) {
      await this.persistUsageMetric({
        session,
        assistantMessageId: assistantId,
        usage,
        providerHost: prepared.providerRequest.providerHost,
      })
    } else {
      log.warn('Skip persisting usage metric because session no longer exists', {
        sessionId: session.id,
      })
    }

    return {
      content: text,
      usage,
      quotaSnapshot,
    }
  }

  private async performProviderRequest(params: {
    sessionId: number
    providerRequest: PreparedChatRequest['providerRequest']
    traceRecorder?: TaskTraceRecorder | null
  }) {
    return this.requester.requestWithBackoff({
      request: {
        url: params.providerRequest.url,
        headers: params.providerRequest.headers,
        body: params.providerRequest.body,
      },
      context: {
        sessionId: params.sessionId,
        provider: params.providerRequest.providerLabel,
        route: '/api/chat/completion',
        timeoutMs: params.providerRequest.timeoutMs,
      },
      traceRecorder: params.traceRecorder,
      traceContext: {
        route: '/api/chat/completion',
        provider: params.providerRequest.providerLabel,
        sessionId: params.sessionId,
      },
    })
  }

  private buildUsage(
    json: any,
    context: { promptTokens: number; contextLimit: number; contextRemaining: number },
  ): NonStreamChatResult['usage'] {
    const built = buildSharedUsage(json, context)
    return {
      ...built,
      prompt_tokens: built.prompt_tokens ?? context.promptTokens,
      completion_tokens: built.completion_tokens ?? 0,
      total_tokens: built.total_tokens ?? context.promptTokens,
      context_limit: context.contextLimit,
      context_remaining: context.contextRemaining,
    }
  }

  private async persistAssistantMessage(params: {
    sessionId: number
    content: string
    reasoning?: string
    saveReasoning: boolean
  }): Promise<number | null> {
    try {
      const saved = await this.prisma.message.create({
        data: {
          sessionId: params.sessionId,
          role: 'assistant',
          content: params.content,
          ...(params.reasoning && params.saveReasoning ? { reasoning: String(params.reasoning) } : {}),
        },
      })
      return saved.id
    } catch (error) {
      log.warn('Persist assistant message failed', {
        sessionId: params.sessionId,
        error: error instanceof Error ? error.message : error,
      })
      return null
    }
  }

  private async persistUsageMetric(params: {
    session: ChatSessionWithConnection
    assistantMessageId: number | null
    usage: { prompt_tokens: number; completion_tokens: number; total_tokens: number; context_limit: number; prompt_cache_hit_tokens?: number; prompt_cache_miss_tokens?: number }
    providerHost: string | null
  }) {
    try {
      await (this.prisma as any).usageMetric.create({
        data: {
          sessionId: params.session.id,
          messageId: params.assistantMessageId ?? undefined,
          model: params.session.modelRawId || 'unknown',
          provider: params.providerHost ?? undefined,
          promptTokens: params.usage.prompt_tokens,
          completionTokens: params.usage.completion_tokens,
          totalTokens: params.usage.total_tokens,
          contextLimit: params.usage.context_limit,
          promptCacheHitTokens: params.usage.prompt_cache_hit_tokens ?? 0,
          promptCacheMissTokens: params.usage.prompt_cache_miss_tokens ?? 0,
        },
      })
    } catch (error) {
      log.warn('Persist usage metric failed', {
        sessionId: params.session.id,
        error: error instanceof Error ? error.message : error,
      })
    }
  }

  private async sessionExists(sessionId: number): Promise<boolean> {
    const count = await this.prisma.chatSession.count({ where: { id: sessionId } })
    return count > 0
  }

  private shouldSaveReasoning(payload: SendMessagePayload): boolean {
    if (typeof payload?.saveReasoning === 'boolean') {
      return payload.saveReasoning
    }
    return true
  }
}
