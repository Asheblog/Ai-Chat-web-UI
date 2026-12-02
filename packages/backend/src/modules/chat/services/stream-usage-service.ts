import { BackendLogger as log } from '../../../utils/logger'
import { persistAssistantFinalResponse as defaultPersistFinal } from '../assistant-message-service'
import type { TaskTraceRecorder } from '../../../utils/task-trace'
import { computeStreamMetrics as computeStreamMetricsShared } from '@aichat/shared/stream-metrics'
import { extractCacheMetrics, readUsageNumbers } from '../../../agent-runtime/usage-numbers'

export type ProviderUsageSnapshot = {
  prompt_tokens?: number
  input_tokens?: number
  promptTokenCount?: number
  completion_tokens?: number
  output_tokens?: number
  candidatesTokenCount?: number
  total_tokens?: number
  totalTokenCount?: number
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  cached_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
  cachedContentTokenCount?: number
  prompt_tokens_details?: { cached_tokens?: number }
  input_tokens_details?: { cached_tokens?: number }
}

export interface FinalizeParams {
  sessionId: number
  modelRawId: string
  providerHost: string | null
  assistantMessageId: number | null
  assistantClientMessageId?: string | null
  clientMessageId?: string | null
  userMessageId?: number | null
  content: string
  reasoningBuffer: string
  reasoningDurationSeconds: number
  promptTokens: number
  completionTokensFallback: number
  contextLimit: number
  providerUsageSeen: boolean
  providerUsageSnapshot: ProviderUsageSnapshot | null
  promptCacheHitTokens: number
  promptCacheMissTokens: number
  reasoningEnabled: boolean
  reasoningSaveToDb: boolean
  traceRecorder?: TaskTraceRecorder
  timing?: {
    requestStartedAt: number
    firstChunkAt?: number | null
    speedStartedAt?: number | null
    completedAt: number
  }
  /** 预计算的 metrics，如果提供则直接使用，否则从 timing 计算 */
  precomputedMetrics?: StreamMetrics
}

export interface FinalizeResult {
  assistantMessageId: number | null
  finalUsage: { prompt: number; completion: number; total: number; contextLimit: number }
  providerUsageSource: 'provider' | 'fallback'
}

export const extractUsageNumbers = (
  u: ProviderUsageSnapshot | null,
): { prompt: number; completion: number; total: number } => {
  try {
    const parsed = readUsageNumbers(u)
    if (!parsed) return { prompt: 0, completion: 0, total: 0 }
    return { prompt: parsed.prompt, completion: parsed.completion, total: parsed.total }
  } catch {
    return { prompt: 0, completion: 0, total: 0 }
  }
}

export const resolveCompletionTokensForMetrics = (params: {
  providerUsageSeen: boolean
  providerUsageSnapshot: ProviderUsageSnapshot | null
  completionTokensFallback: number
}): number => {
  const fallback = Math.max(0, Number(params.completionTokensFallback) || 0)
  if (!params.providerUsageSeen) return fallback

  const providerNums = extractUsageNumbers(params.providerUsageSnapshot)
  const providerValid =
    providerNums.prompt > 0 || providerNums.completion > 0 || providerNums.total > 0
  if (!providerValid) return fallback

  if (providerNums.completion > 0) return providerNums.completion
  return Math.max(0, providerNums.total - providerNums.prompt)
}

export interface StreamMetrics {
  firstTokenLatencyMs: number | null
  responseTimeMs: number
  tokensPerSecond: number
}

export interface ComputeMetricsParams {
  timing: {
    requestStartedAt: number
    firstChunkAt?: number | null
    /** 用于计算 tokensPerSecond 的起始锚点。如果提供，tokensPerSecond 使用
     * speedStartedAt → completedAt 窗口而非 firstChunkAt → completedAt。
     * 适用于 reasoning 阶段先于可见正文到达的场景，避免 reasoning 时长稀释 TPS。 */
    speedStartedAt?: number | null
    completedAt: number
  }
  completionTokens: number
}

/**
 * 计算流式响应的性能指标（纯计算，不涉及持久化）。
 * 核心实现已收敛至 @aichat/shared/stream-metrics；此处保留取整包装，
 * 维持后端持久化字段的历史精度。
 */
export const computeStreamMetrics = (params: ComputeMetricsParams): StreamMetrics => {
  const metrics = computeStreamMetricsShared(params)
  return {
    firstTokenLatencyMs:
      metrics.firstTokenLatencyMs == null ? null : Math.max(0, Math.round(metrics.firstTokenLatencyMs)),
    responseTimeMs: Math.max(0, Math.round(metrics.responseTimeMs)),
    tokensPerSecond: metrics.tokensPerSecond,
  }
}

export interface StreamUsageServiceDeps {
  persistAssistantFinalResponse?: typeof defaultPersistFinal
  logger?: Pick<typeof console, 'warn'>
}

export class StreamUsageService {
  private persistAssistantFinalResponse: typeof defaultPersistFinal
  private logger: Pick<typeof console, 'warn'>

  constructor(deps: StreamUsageServiceDeps = {}) {
    this.persistAssistantFinalResponse =
      deps.persistAssistantFinalResponse ?? defaultPersistFinal
    this.logger = deps.logger ?? log
  }

  async finalize(params: FinalizeParams): Promise<FinalizeResult> {
    const providerNums = params.providerUsageSeen
      ? extractUsageNumbers(params.providerUsageSnapshot)
      : { prompt: 0, completion: 0, total: 0 }
    const providerValid =
      providerNums.prompt > 0 || providerNums.completion > 0 || providerNums.total > 0
    const finalUsage = providerValid
      ? providerNums
      : {
          prompt: params.promptTokens,
          completion: params.completionTokensFallback,
          total: params.promptTokens + params.completionTokensFallback,
        }

    // 使用预计算的 metrics，如果没有则现场计算
    const metrics = params.precomputedMetrics ?? (params.timing
      ? computeStreamMetrics({
          timing: {
            requestStartedAt: params.timing.requestStartedAt,
            firstChunkAt: params.timing.firstChunkAt,
            speedStartedAt: params.timing.speedStartedAt,
            completedAt: params.timing.completedAt,
          },
          completionTokens: finalUsage.completion,
        })
      : { firstTokenLatencyMs: null, responseTimeMs: 0, tokensPerSecond: 0 })

    const { firstTokenLatencyMs, responseTimeMs, tokensPerSecond } = metrics

    const snapshotCache = params.providerUsageSeen && params.providerUsageSnapshot
      ? extractCacheMetrics(params.providerUsageSnapshot)
      : {}
    const resolvedCacheHit =
      params.promptCacheHitTokens > 0
        ? params.promptCacheHitTokens
        : (snapshotCache.prompt_cache_hit_tokens ?? params.promptCacheHitTokens ?? 0)
    const resolvedCacheMiss =
      params.promptCacheMissTokens > 0
        ? params.promptCacheMissTokens
        : (snapshotCache.prompt_cache_miss_tokens ?? params.promptCacheMissTokens ?? 0)

    let persistedAssistantMessageId = params.assistantMessageId
    const trimmedContent = params.content.trim()
    if (trimmedContent) {
      const shouldPersistReasoning =
        params.reasoningEnabled &&
        params.reasoningSaveToDb &&
        params.reasoningBuffer.trim().length > 0

      const persistedId = await this.persistAssistantFinalResponse({
        sessionId: params.sessionId,
        existingMessageId: params.assistantMessageId,
        assistantClientMessageId: params.assistantClientMessageId,
        fallbackClientMessageId: params.clientMessageId,
        parentMessageId: params.userMessageId ?? null,
        content: trimmedContent,
        streamReasoning: shouldPersistReasoning ? params.reasoningBuffer.trim() : null,
        reasoning: shouldPersistReasoning ? params.reasoningBuffer.trim() : null,
        reasoningDurationSeconds: shouldPersistReasoning ? params.reasoningDurationSeconds : null,
        streamError: null,
        usage: {
          promptTokens: finalUsage.prompt,
          completionTokens: finalUsage.completion,
          totalTokens: finalUsage.total,
          contextLimit: params.contextLimit,
          promptCacheHitTokens: resolvedCacheHit,
          promptCacheMissTokens: resolvedCacheMiss,
        },
        metrics: {
          firstTokenLatencyMs,
          responseTimeMs,
          tokensPerSecond,
        },
        model: params.modelRawId,
        provider: params.providerHost ?? undefined,
      })
      if (persistedId) {
        persistedAssistantMessageId = persistedId
        params.traceRecorder?.log('db:persist_final', {
          messageId: persistedId,
          length: trimmedContent.length,
          promptTokens: finalUsage.prompt,
          completionTokens: finalUsage.completion,
          totalTokens: finalUsage.total,
          source: 'stream_final',
        })
      }
    }

    return {
      assistantMessageId: persistedAssistantMessageId,
      finalUsage: { ...finalUsage, contextLimit: params.contextLimit },
      providerUsageSource: providerValid ? 'provider' : 'fallback',
    }
  }
}
