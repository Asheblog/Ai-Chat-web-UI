/**
 * Reverse Image Search 工具处理器（DeepSeek image_to_image）。
 *
 * 仅当联网搜索已启用、启用 DeepSeek 引擎且配置了 DeepSeek API Key 时注册；
 * 支持引用用户最近带图消息的附件（user_image_index，默认 1）或远程图片 URL（image_url，二选一），
 * 自动路由至 DeepSeek 以图搜图引擎，可选传 region（0~1 相对裁剪区域）与辅助 query。
 */

import { randomUUID } from 'node:crypto'
import { DeepSeekToolError, runDeepSeekSearch, type DeepSeekImageInput, type DeepSeekImageRegion } from '../../../utils/deepseek-tools'
import { buildContentMetadata, type WebSearchHit } from '../../../utils/web-search'
import { truncateText } from '../../../utils/parsers'
import { combineAbortSignals } from '../../../utils/abort-signal'
import { buildEngineBackoffKey, getEngineBackoff } from './web-search-backoff'
import { buildEvidenceSummary, buildRetrievalOutcome, buildTerminalOutcome, type RetrievalRestriction } from './web-search-outcome'
import { slimHitsForModel } from './web-search-model-output'
import type {
  IToolHandler,
  ToolCall,
  ToolCallContext,
  ToolDefinition,
  ToolHandlerResult,
  WebSearchHandlerConfig,
} from '../../../agent-runtime/tool-handler-types'

const SUPPORTED_IMAGE_MIMES = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/gif', 'image/webp'])
const DEFAULT_PARALLEL_TIMEOUT_MS = 12_000
const DEFAULT_LIMIT = 4
const MAX_LIMIT = 50
const MAX_QUERY_CODE_POINTS = 10_000
const DEFAULT_RESTRICTION: RetrievalRestriction = { restricted: false, requested: [], effective: [] }

const parsePositiveInt = (value: unknown): number | null => {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const normalized = Math.floor(value)
    return normalized >= 1 ? normalized : null
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number.parseInt(value.trim(), 10)
    if (Number.isFinite(parsed) && parsed >= 1) return parsed
  }
  return null
}

const parseRegionArg = (
  raw: unknown,
): { ok: true; region?: DeepSeekImageRegion } | { ok: false; message: string } => {
  if (raw === undefined || raw === null) return { ok: true }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'region must be an object with x_min, y_min, x_max, y_max in [0, 1]' }
  }
  const record = raw as Record<string, unknown>
  const readCoord = (key: keyof DeepSeekImageRegion, fallback: number): number | null => {
    const value = record[key]
    if (value === undefined) return fallback
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      return null
    }
    return value
  }
  const x_min = readCoord('x_min', 0)
  const y_min = readCoord('y_min', 0)
  const x_max = readCoord('x_max', 1)
  const y_max = readCoord('y_max', 1)
  if (x_min === null || y_min === null || x_max === null || y_max === null) {
    return { ok: false, message: 'region coordinates must be finite numbers between 0 and 1' }
  }
  if (x_max <= x_min || y_max <= y_min) {
    return { ok: false, message: 'region requires x_max > x_min and y_max > y_min' }
  }
  return { ok: true, region: { x_min, y_min, x_max, y_max } }
}

const stripBase64Prefix = (data: string): string => {
  const trimmed = data.trim()
  const commaIndex = trimmed.startsWith('data:') ? trimmed.indexOf(',') : -1
  return (commaIndex >= 0 ? trimmed.slice(commaIndex + 1) : trimmed).replace(/\s+/g, '')
}

const classifyErrorCode = (error: unknown): string => {
  if (error instanceof DeepSeekToolError) return error.code
  const message = error instanceof Error ? error.message : ''
  if (message.includes('429')) return 'HTTP_429'
  if (message.includes('503')) return 'HTTP_503'
  if (message.includes('timeout')) return 'TIMEOUT'
  return 'SEARCH_ERROR'
}

export class ReverseImageSearchToolHandler implements IToolHandler {
  readonly toolName = 'reverse_image_search'
  private config: WebSearchHandlerConfig

  constructor(config: WebSearchHandlerConfig) {
    this.config = config
  }

  get toolDefinition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: 'reverse_image_search',
        description:
          'Use this tool for reverse image search (image-to-image) powered by DeepSeek when the user wants to find the origin, source page, similar images, or identify content in an uploaded image or an image URL. Provide exactly one of user_image_index (1-based index of the latest user-uploaded image, default 1) or image_url. Optional query refines intent; optional region crops to a [0,1] relative box.',
        parameters: {
          type: 'object',
          properties: {
            user_image_index: {
              type: 'integer',
              minimum: 1,
              description: '1-based index of an image attached in the latest user message (defaults to 1 when neither image_url nor user_image_index is given). Cannot be combined with image_url.',
            },
            image_url: {
              type: 'string',
              description: 'Public HTTP(S) URL of the query image to reverse-search. Cannot be combined with user_image_index.',
            },
            query: {
              type: 'string',
              description: 'Optional auxiliary search text to guide reverse image search (1-10000 Unicode characters).',
            },
            region: {
              type: 'object',
              properties: {
                x_min: { type: 'number', description: 'Left bound in [0, 1], default 0.' },
                y_min: { type: 'number', description: 'Top bound in [0, 1], default 0.' },
                x_max: { type: 'number', description: 'Right bound in [0, 1], default 1.' },
                y_max: { type: 'number', description: 'Bottom bound in [0, 1], default 1.' },
              },
              description: 'Optional relative crop box within the query image; requires x_max > x_min and y_max > y_min.',
            },
            count: {
              type: 'integer',
              minimum: 1,
              maximum: 50,
              description: 'Maximum number of results to return (1-50).',
            },
            need_content: {
              type: 'boolean',
              description: 'Set true to request interleaved page text/image segments in content.',
            },
          },
          required: [],
        },
      },
    }
  }

  canHandle(toolName: string): boolean {
    return toolName === this.toolName
  }

  private buildInvalidResult(
    context: ToolCallContext,
    callId: string,
    toolCall: ToolCall,
    message: string,
    query = '',
  ): ToolHandlerResult {
    const outcome = buildTerminalOutcome({
      status: 'failed',
      reason: 'invalid_request',
      restriction: DEFAULT_RESTRICTION,
    })
    const evidenceSummary = buildEvidenceSummary({
      source: 'search',
      queries: query ? [query] : [],
      hits: 0,
      evidence: outcome.evidence,
      engines: [],
      failures: [],
      truncated: 0,
      restriction: DEFAULT_RESTRICTION,
      timeRange: null,
    })
    context.sendToolEvent({
      id: callId,
      tool: this.toolName,
      stage: 'error',
      query,
      error: message,
      summary: '以图搜图请求参数无效',
      details: { errorCode: 'INVALID_REQUEST', groupId: callId, retrievalOutcome: outcome },
    })
    return {
      toolCallId: callId,
      toolName: this.toolName,
      message: {
        role: 'tool',
        tool_call_id: toolCall.id,
        name: this.toolName,
        content: JSON.stringify({
          query,
          error: message,
          errorCode: 'INVALID_REQUEST',
          hits: [],
          retrievalOutcome: outcome,
          evidenceSummary,
        }),
      },
    }
  }

  async handle(
    toolCall: ToolCall,
    args: Record<string, unknown>,
    context: ToolCallContext,
  ): Promise<ToolHandlerResult> {
    const callId = toolCall.id || randomUUID()
    const query = typeof args.query === 'string' ? args.query.trim() : ''
    const requestAborted = () => Boolean(context.requestSignal?.aborted)

    const publishCancelled = (): ToolHandlerResult => {
      const outcome = buildTerminalOutcome({
        status: 'cancelled',
        reason: 'request_cancelled',
        restriction: DEFAULT_RESTRICTION,
        cancelled: true,
      })
      const evidenceSummary = buildEvidenceSummary({
        source: 'search',
        queries: query ? [query] : [],
        hits: 0,
        evidence: outcome.evidence,
        engines: [],
        failures: [],
        truncated: 0,
        restriction: DEFAULT_RESTRICTION,
        timeRange: null,
      })
      context.sendToolEvent({
        id: callId,
        tool: this.toolName,
        stage: 'result',
        query,
        hits: [],
        summary: '以图搜图已取消',
        details: { groupId: callId, cancelled: true, retrievalOutcome: outcome, evidenceSummary },
      })
      return {
        toolCallId: callId,
        toolName: this.toolName,
        message: {
          role: 'tool',
          tool_call_id: toolCall.id,
          name: this.toolName,
          content: JSON.stringify({
            query,
            hits: [],
            summary: '本次以图搜图已取消。',
            retrievalOutcome: outcome,
            evidenceSummary,
          }),
        },
      }
    }

    if (requestAborted()) return publishCancelled()

    const apiKey = (this.config.apiKeys?.deepseek || '').trim()
    if (!apiKey) {
      return this.buildInvalidResult(
        context,
        callId,
        toolCall,
        'DeepSeek API key is not configured for reverse_image_search',
        query,
      )
    }

    if (query && Array.from(query).length > MAX_QUERY_CODE_POINTS) {
      return this.buildInvalidResult(
        context,
        callId,
        toolCall,
        `query must contain 1-${MAX_QUERY_CODE_POINTS} Unicode characters`,
        query,
      )
    }

    const rawImageUrl = typeof args.image_url === 'string' ? args.image_url.trim() : ''
    const hasUserImageIndex = args.user_image_index !== undefined && args.user_image_index !== null && args.user_image_index !== ''
    if (rawImageUrl && hasUserImageIndex) {
      return this.buildInvalidResult(
        context,
        callId,
        toolCall,
        'Provide either image_url or user_image_index, not both',
        query,
      )
    }

    const regionParsed = parseRegionArg(args.region)
    if (!regionParsed.ok) {
      return this.buildInvalidResult(context, callId, toolCall, regionParsed.message, query)
    }

    let imageInput: DeepSeekImageInput
    let imageSource: 'url' | 'user_attachment'
    let userImageIndex: number | undefined
    if (rawImageUrl) {
      imageSource = 'url'
      imageInput = { url: rawImageUrl, ...(regionParsed.region ? { region: regionParsed.region } : {}) }
    } else {
      let index = 1
      if (hasUserImageIndex) {
        const parsedIndex = parsePositiveInt(args.user_image_index)
        if (parsedIndex === null) {
          return this.buildInvalidResult(
            context,
            callId,
            toolCall,
            'user_image_index must be a positive integer (1-based)',
            query,
          )
        }
        index = parsedIndex
      }
      const userImages = context.userImages || []
      if (userImages.length === 0) {
        return this.buildInvalidResult(
          context,
          callId,
          toolCall,
          'No user-uploaded image is available in this turn; upload an image or pass image_url',
          query,
        )
      }
      const selected = userImages[index - 1]
      if (!selected) {
        return this.buildInvalidResult(
          context,
          callId,
          toolCall,
          `user_image_index ${index} is out of range (available: ${userImages.length})`,
          query,
        )
      }
      const mime = (selected.mime || '').trim().toLowerCase()
      if (!SUPPORTED_IMAGE_MIMES.has(mime)) {
        return this.buildInvalidResult(
          context,
          callId,
          toolCall,
          `Unsupported image format "${mime || 'unknown'}"; supported formats are JPEG, PNG, GIF, WebP`,
          query,
        )
      }
      const pureBase64 = stripBase64Prefix(selected.data || '')
      if (!pureBase64) {
        return this.buildInvalidResult(context, callId, toolCall, 'Selected image attachment is empty', query)
      }
      userImageIndex = index
      imageSource = 'user_attachment'
      imageInput = { base64: pureBase64, ...(regionParsed.region ? { region: regionParsed.region } : {}) }
    }

    const configLimit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(this.config.resultLimit || DEFAULT_LIMIT)))
    const requestedCount = parsePositiveInt(args.count)
    const appliedLimit = requestedCount
      ? Math.max(1, Math.min(MAX_LIMIT, requestedCount))
      : configLimit
    const needContent =
      args.need_content === true ||
      (typeof args.need_content === 'string' && args.need_content.trim().toLowerCase() === 'true')

    const backoff = getEngineBackoff()
    const backoffEpoch = backoff.currentEpoch()
    const backoffKey = buildEngineBackoffKey({
      engine: 'deepseek',
      apiKey,
      endpoint: this.config.endpoint,
      connectionId: context.connectionId,
    })
    const inspection = backoff.inspect(backoffKey)
    let probeLease: ReturnType<typeof backoff.acquireProbeLease> | undefined
    if (inspection.blocked) {
      const lease = backoff.acquireProbeLease(backoffKey, { allowCooling: true })
      if (!lease) {
        const outcome = buildTerminalOutcome({
          status: 'failed',
          reason: 'all_sources_cooling_down',
          restriction: DEFAULT_RESTRICTION,
          skippedEngines: [{ engine: 'deepseek', retryAfterMs: inspection.retryAfterMs }],
          exhaustedOverride: 'all_cooling_down',
        })
        const evidenceSummary = buildEvidenceSummary({
          source: 'search',
          queries: query ? [query] : [],
          hits: 0,
          evidence: outcome.evidence,
          engines: ['deepseek'],
          failures: [],
          truncated: 0,
          restriction: DEFAULT_RESTRICTION,
          timeRange: null,
        })
        context.sendToolEvent({
          id: callId,
          tool: this.toolName,
          stage: 'error',
          query,
          error: 'DeepSeek search engine is cooling down after repeated failures',
          details: { groupId: callId, errorCode: 'ALL_COOLING_DOWN', retrievalOutcome: outcome },
        })
        return {
          toolCallId: callId,
          toolName: this.toolName,
          message: {
            role: 'tool',
            tool_call_id: toolCall.id,
            name: this.toolName,
            content: JSON.stringify({
              query,
              error: 'DeepSeek search engine is cooling down after repeated failures',
              errorCode: 'ALL_COOLING_DOWN',
              hits: [],
              retrievalOutcome: outcome,
              evidenceSummary,
            }),
          },
        }
      }
      probeLease = lease
    } else if (inspection.probe) {
      const lease = backoff.acquireProbeLease(backoffKey)
      if (!lease) {
        const outcome = buildTerminalOutcome({
          status: 'failed',
          reason: 'all_sources_cooling_down',
          restriction: DEFAULT_RESTRICTION,
          skippedEngines: [{ engine: 'deepseek', retryAfterMs: inspection.retryAfterMs }],
          exhaustedOverride: 'all_cooling_down',
        })
        const evidenceSummary = buildEvidenceSummary({
          source: 'search',
          queries: query ? [query] : [],
          hits: 0,
          evidence: outcome.evidence,
          engines: ['deepseek'],
          failures: [],
          truncated: 0,
          restriction: DEFAULT_RESTRICTION,
          timeRange: null,
        })
        context.sendToolEvent({
          id: callId,
          tool: this.toolName,
          stage: 'error',
          query,
          error: 'DeepSeek search engine is cooling down after repeated failures',
          details: { groupId: callId, errorCode: 'ALL_COOLING_DOWN', retrievalOutcome: outcome },
        })
        return {
          toolCallId: callId,
          toolName: this.toolName,
          message: {
            role: 'tool',
            tool_call_id: toolCall.id,
            name: this.toolName,
            content: JSON.stringify({
              query,
              error: 'DeepSeek search engine is cooling down after repeated failures',
              errorCode: 'ALL_COOLING_DOWN',
              hits: [],
              retrievalOutcome: outcome,
              evidenceSummary,
            }),
          },
        }
      }
      probeLease = lease
    }

    context.sendToolEvent({
      id: callId,
      tool: this.toolName,
      stage: 'start',
      query,
      summary: userImageIndex
        ? `以图搜图：DeepSeek / 用户附图 #${userImageIndex}`
        : '以图搜图：DeepSeek / 图片链接',
      details: {
        groupId: callId,
        engine: 'deepseek',
        searchType: 'image_to_image',
        imageSource,
        ...(userImageIndex !== undefined ? { userImageIndex } : {}),
        ...(imageSource === 'url' ? { imageUrl: rawImageUrl } : {}),
        ...(regionParsed.region ? { region: regionParsed.region } : {}),
        appliedLimit,
        ...(query ? { originalQuery: query } : {}),
      },
    })

    const timeoutMs = Math.max(
      1000,
      Math.min(120_000, Math.floor(this.config.parallelTimeoutMs || DEFAULT_PARALLEL_TIMEOUT_MS)),
    )
    const abortController = new AbortController()
    let timedOut = false
    const timeoutId = setTimeout(() => {
      timedOut = true
      abortController.abort()
    }, timeoutMs)
    const combinedSignal = combineAbortSignals(abortController.signal, context.requestSignal)
    const startedAt = Date.now()

    try {
      const rawHits = await runDeepSeekSearch(query, {
        apiKey,
        type: 'image_to_image',
        limit: appliedLimit,
        domains: this.config.domains,
        includeRawContent: needContent,
        image: imageInput,
        signal: combinedSignal.signal,
      })

      const hits: WebSearchHit[] = rawHits.map((hit, index): WebSearchHit => {
        const snippet = hit.snippet || ''
        const content = typeof hit.content === 'string' ? hit.content : ''
        return {
          title: hit.title,
          url: hit.url,
          snippet,
          ...(content ? { content } : {}),
          ...(snippet
            ? {
                contentKind: 'snippet' as const,
                contentSource: 'deepseek',
                contentMetadata: buildContentMetadata('deepseek', 'snippet', snippet),
              }
            : {}),
          ...(hit.imageUrl ? { imageUrl: hit.imageUrl } : {}),
          ...(hit.thumbnailUrl ? { thumbnailUrl: hit.thumbnailUrl } : {}),
          ...(hit.originImageUrl ? { originImageUrl: hit.originImageUrl } : {}),
          ...(hit.imageAlt ? { imageAlt: hit.imageAlt } : {}),
          ...(hit.rerankScore !== undefined ? { rerankScore: hit.rerankScore } : {}),
          ...(hit.publishedDate ? { publishedDate: hit.publishedDate } : {}),
          ...(hit.siteName ? { siteName: hit.siteName } : {}),
          ...(hit.authority !== undefined ? { authority: hit.authority } : {}),
          engine: 'deepseek',
          sourceEngines: ['deepseek'],
          ...(query ? { query } : {}),
          queryLanguage: query ? undefined : 'unknown',
          rank: index + 1,
        }
      })

      const durationMs = Date.now() - startedAt
      if (probeLease) backoff.recordSuccess(backoffKey, { lease: probeLease })
      else backoff.recordSuccess(backoffKey, { epoch: backoffEpoch })

      const retrievalOutcome = buildRetrievalOutcome({
        taskResults: [
          {
            task: {
              engine: 'deepseek',
              query: query || (userImageIndex ? `user_image_index:${userImageIndex}` : 'image_url'),
              queryLanguage: 'unknown',
              queryIndex: 0,
              taskIndex: 0,
            },
            status: 'success',
            hits,
          },
        ],
        attempted: 1,
        skippedEngines: [],
        autoRead: {
          state: 'off',
          requested: 0,
          candidatesExamined: 0,
          bodies: 0,
          summaryOnly: 0,
          failed: 0,
          skipped: 0,
        },
        evidence: { article: 0, structured: 0, summary: 0, none: 0 },
        cancelled: false,
        totalHits: hits.length,
        restriction: DEFAULT_RESTRICTION,
        timeRange: null,
      })
      const evidenceSummary = buildEvidenceSummary({
        source: 'search',
        queries: query ? [query] : [],
        hits: hits.length,
        evidence: retrievalOutcome.evidence,
        engines: ['deepseek'],
        failures: [],
        truncated: 0,
        restriction: DEFAULT_RESTRICTION,
        timeRange: null,
      })

      const lines = hits.map((hit, idx) => {
        const alt =
          hit.imageAlt && hit.imageAlt !== hit.title ? ` | ImageAlt: ${hit.imageAlt}` : ''
        const img = hit.imageUrl || hit.thumbnailUrl || hit.originImageUrl
        return `${idx + 1}. ${hit.title || 'Untitled'}\nURL: ${hit.url}\nEngine: deepseek${
          img ? `\nImage: ${img}${alt}` : ''
        }${hit.snippet ? `\nSummary: ${truncateText(hit.snippet, 300)}` : ''}`
      })
      const summaryText =
        hits.length === 0
          ? `Reverse image search returned no results${query ? ` for "${query}"` : ''}.`
          : `Reverse image search results${query ? ` for "${query}"` : ''}:\n\n${lines.join('\n\n')}`

      context.sendToolEvent({
        id: callId,
        tool: this.toolName,
        stage: 'result',
        query,
        hits,
        summary:
          hits.length === 0
            ? '以图搜图完成，未找到匹配图片'
            : `以图搜图完成：DeepSeek 命中 ${hits.length} 条`,
        details: {
          groupId: callId,
          engine: 'deepseek',
          searchType: 'image_to_image',
          imageSource,
          ...(userImageIndex !== undefined ? { userImageIndex } : {}),
          hitsCount: hits.length,
          durationMs,
          retrievalOutcome,
          evidenceSummary,
        },
      })

      return {
        toolCallId: callId,
        toolName: this.toolName,
        message: {
          role: 'tool',
          tool_call_id: toolCall.id,
          name: this.toolName,
          content: JSON.stringify({
            query,
            engine: 'deepseek',
            searchType: 'image_to_image',
            retrievalOutcome,
            evidenceSummary,
            hits: slimHitsForModel(hits),
            summary: truncateText(summaryText, 2400),
            temporaryImageLinksNotice:
              'DeepSeek image.url and image.thumbnail_url are temporary links valid for 7 days; originImageUrl is not guaranteed to be accessible.',
          }),
        },
      }
    } catch (error: unknown) {
      if (requestAborted()) {
        if (probeLease) backoff.releaseProbe(backoffKey, { lease: probeLease })
        return publishCancelled()
      }
      const isTimeout = timedOut && !requestAborted()
      const status = error instanceof DeepSeekToolError ? error.status : undefined
      const message = isTimeout
        ? `Reverse image search timed out after ${timeoutMs}ms`
        : error instanceof Error
          ? error.message
          : 'Reverse image search failed'
      const errorCode = isTimeout ? 'TIMEOUT' : classifyErrorCode(error)
      const retryable = status !== 400 && status !== 401 && status !== 402 && status !== 413
      if (retryable) {
        const failureKind: 'rate_limited' | 'upstream_error' | 'timeout' = isTimeout
          ? 'timeout'
          : status === 429
            ? 'rate_limited'
            : 'upstream_error'
        backoff.recordFailure(backoffKey, failureKind, {
          ...(status ? { errorCode } : {}),
          ...(probeLease ? { lease: probeLease } : { epoch: backoffEpoch }),
        })
      } else if (probeLease) {
        backoff.releaseProbe(backoffKey, { lease: probeLease })
      }
      const outcome = buildTerminalOutcome({
        status: isTimeout ? 'timeout' : 'failed',
        reason: isTimeout ? 'all_sources_timed_out' : 'all_sources_failed',
        restriction: DEFAULT_RESTRICTION,
        retryable,
      })
      const evidenceSummary = buildEvidenceSummary({
        source: 'search',
        queries: query ? [query] : [],
        hits: 0,
        evidence: outcome.evidence,
        engines: ['deepseek'],
        failures: [{ url: '', reason: 'unknown' }],
        truncated: 0,
        restriction: DEFAULT_RESTRICTION,
        timeRange: null,
      })
      context.sendToolEvent({
        id: callId,
        tool: this.toolName,
        stage: 'error',
        query,
        summary: '以图搜图失败',
        error: message,
        details: {
          errorCode,
          groupId: callId,
          cancelled: false,
          ...(typeof status === 'number' ? { httpStatus: status } : {}),
          retrievalOutcome: outcome,
        },
      })
      return {
        toolCallId: callId,
        toolName: this.toolName,
        message: {
          role: 'tool',
          tool_call_id: toolCall.id,
          name: this.toolName,
          content: JSON.stringify({
            query,
            error: message,
            errorCode,
            hits: [],
            retrievalOutcome: outcome,
            evidenceSummary,
          }),
        },
      }
    } finally {
      clearTimeout(timeoutId)
      combinedSignal.cleanup()
    }
  }
}
