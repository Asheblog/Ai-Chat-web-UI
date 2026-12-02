import type { PrismaClient } from '@prisma/client'
import { createTtlCache } from '@aichat/shared'
import { prisma as defaultPrisma } from '../../db'
import {
  getReasoningMaxOutputTokensDefault as defaultGetReasoningMaxOutputTokensDefault,
  getSystemContextTokenLimit as defaultGetSystemContextTokenLimit,
} from '../settings/legacy-utils'
import {
  parseModelMeta,
  readModelContextWindow,
  readModelMaxOutputTokens,
} from '../catalog/model-override'

type Provider = string | null | undefined

type CacheKey = `${number | 'none'}:${string | 'none'}`

const KNOWN_OPENAI_CONTEXT_WINDOWS: Array<{ match: RegExp; tokens: number }> = [
  { match: /^gpt-4o-mini(-.*)?$/i, tokens: 64_000 },
  { match: /^gpt-4o(-.*)?$/i, tokens: 128_000 },
  { match: /^gpt-4.1-mini(-.*)?$/i, tokens: 64_000 },
  { match: /^gpt-4.1(-.*)?$/i, tokens: 128_000 },
  { match: /^gpt-4-turbo(-.*)?$/i, tokens: 128_000 },
  { match: /^gpt-4(-.*)?$/i, tokens: 8_192 },
  { match: /^gpt-3.5-turbo(-.*)?$/i, tokens: 16_385 },
  { match: /^o1-mini(-.*)?$/i, tokens: 128_000 },
  { match: /^o1-preview(-.*)?$/i, tokens: 128_000 },
]

const KNOWN_GOOGLE_CONTEXT_WINDOWS: Array<{ match: RegExp; tokens: number }> = [
  { match: /^gemini-1\.5-pro(-.*)?$/i, tokens: 1_000_000 },
  { match: /^gemini-1\.5-flash(-.*)?$/i, tokens: 1_000_000 },
]

const KNOWN_ANTHROPIC_CONTEXT_WINDOWS: Array<{ match: RegExp; tokens: number }> = [
  { match: /^claude-.*/i, tokens: 200_000 },
]

const KNOWN_COMPLETION_LIMITS: Array<{ provider?: Provider; match: RegExp; tokens: number }> = [
  { match: /^deepseek-chat(-.*)?$/i, tokens: 4_096 },
  { match: /^deepseek-r1(-.*)?$/i, tokens: 8_192 },
]

const coercePositive = (value: number): number => {
  if (!Number.isFinite(value) || value <= 0) return 0
  return Math.floor(value)
}

const parseMetaContextWindow = (metaJson: string | null | undefined): number | null =>
  readModelContextWindow(parseModelMeta(metaJson))

const parseMetaCompletionLimit = (metaJson: string | null | undefined): number | null =>
  readModelMaxOutputTokens(parseModelMeta(metaJson))

export interface ContextWindowServiceDeps {
  prisma?: PrismaClient
  getReasoningMaxOutputTokensDefault?: typeof defaultGetReasoningMaxOutputTokensDefault
  getSystemContextTokenLimit?: typeof defaultGetSystemContextTokenLimit
  cacheTtlMs?: number
  maxCacheEntries?: number
  now?: () => number
}

const DEFAULT_CACHE_TTL_MS = 5 * 60 * 1000
const DEFAULT_MAX_CACHE_ENTRIES = 512

export class ContextWindowService {
  private prisma: PrismaClient
  private getReasoningMaxOutputTokensDefault: typeof defaultGetReasoningMaxOutputTokensDefault
  private getSystemContextTokenLimit: typeof defaultGetSystemContextTokenLimit
  private cacheTtlMs: number
  private maxCacheEntries: number
  private now: () => number
  private contextCache: ReturnType<typeof createTtlCache<CacheKey, number>>
  private completionCache: ReturnType<typeof createTtlCache<CacheKey, number>>

  constructor(deps: ContextWindowServiceDeps = {}) {
    this.prisma = deps.prisma ?? defaultPrisma
    this.getReasoningMaxOutputTokensDefault =
      deps.getReasoningMaxOutputTokensDefault ?? defaultGetReasoningMaxOutputTokensDefault
    this.getSystemContextTokenLimit = deps.getSystemContextTokenLimit ?? defaultGetSystemContextTokenLimit
    this.cacheTtlMs = deps.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS
    this.maxCacheEntries = deps.maxCacheEntries ?? DEFAULT_MAX_CACHE_ENTRIES
    this.now = deps.now ?? (() => Date.now())
    this.contextCache = createTtlCache<CacheKey, number>({
      ttlMs: this.cacheTtlMs,
      maxEntries: this.maxCacheEntries,
      now: this.now,
    })
    this.completionCache = createTtlCache<CacheKey, number>({
      ttlMs: this.cacheTtlMs,
      maxEntries: this.maxCacheEntries,
      now: this.now,
    })
  }

  guessKnownContextWindow(provider: Provider, rawId: string | null | undefined): number | null {
    if (!rawId) return null
    const target = rawId.toLowerCase()
    const rules =
      provider === 'google_genai'
        ? KNOWN_GOOGLE_CONTEXT_WINDOWS
        : provider === 'anthropic'
          ? KNOWN_ANTHROPIC_CONTEXT_WINDOWS
          : KNOWN_OPENAI_CONTEXT_WINDOWS
    for (const item of rules) {
      if (item.match.test(target)) {
        return item.tokens
      }
    }
    return null
  }

  guessKnownCompletionLimit(provider: Provider, rawId: string | null | undefined): number | null {
    if (!rawId) return null
    const target = rawId.toLowerCase()
    for (const item of KNOWN_COMPLETION_LIMITS) {
      if (item.provider && provider && item.provider !== provider) continue
      if (item.match.test(target)) {
        return item.tokens
      }
    }
    return null
  }

  async resolveContextLimit(options: { connectionId?: number | null; rawModelId?: string | null; provider?: Provider }) {
    const connectionId = options.connectionId ?? null
    const rawId = options.rawModelId ?? null
    const provider = options.provider ?? null
    const cacheKey: CacheKey = `${connectionId ?? 'none'}:${rawId ?? 'none'}`
    const cached = this.contextCache.get(cacheKey)
    if (cached !== undefined) {
      return cached
    }

    let contextWindow = 0

    if (connectionId !== null && rawId) {
      const catalog = await this.prisma.modelCatalog.findFirst({
        where: { connectionGroupId: connectionId, rawId },
        select: { metaJson: true },
      })
      contextWindow = coercePositive(parseMetaContextWindow(catalog?.metaJson) ?? 0)
    }

    if (!contextWindow && rawId) {
      const guessed = this.guessKnownContextWindow(provider, rawId)
      if (guessed) {
        contextWindow = guessed
      }
    }

    if (!contextWindow) {
      const fallback = await this.getSystemContextTokenLimit()
      contextWindow = coercePositive(fallback)
    }

    if (!contextWindow) {
      throw new Error('Context window is not configured for the selected model')
    }

    this.contextCache.set(cacheKey, contextWindow)
    return contextWindow
  }

  private invalidateCache(
    cache: ReturnType<typeof createTtlCache<CacheKey, number>>,
    connectionId?: number | null,
    rawModelId?: string | null,
  ): void {
    if (connectionId === undefined && rawModelId === undefined) {
      cache.clear()
      return
    }
    if (connectionId !== undefined && rawModelId === undefined) {
      const prefix = `${connectionId ?? 'none'}:`
      cache.invalidateWhere((key) => key.startsWith(prefix))
      return
    }
    if (connectionId === undefined && rawModelId !== undefined) {
      const suffix = `:${rawModelId ?? 'none'}`
      cache.invalidateWhere((key) => key.endsWith(suffix))
      return
    }
    const key: CacheKey = `${connectionId ?? 'none'}:${rawModelId ?? 'none'}`
    cache.delete(key)
  }

  invalidateContextWindowCache(connectionId?: number | null, rawModelId?: string | null) {
    this.invalidateCache(this.contextCache, connectionId, rawModelId)
  }

  /** 返回 null 表示「自动」：调用方按协议决定省略上限或使用协议必填默认值。 */
  async resolveCompletionLimit(options: { connectionId?: number | null; rawModelId?: string | null; provider?: Provider }): Promise<number | null> {
    const connectionId = options.connectionId ?? null
    const rawId = options.rawModelId ?? null
    const provider = options.provider ?? null
    const cacheKey: CacheKey = `${connectionId ?? 'none'}:${rawId ?? 'none'}`
    const cached = this.completionCache.get(cacheKey)
    if (cached !== undefined) {
      return cached > 0 ? cached : null
    }

    let completionLimit = 0

    if (connectionId !== null && rawId) {
      const catalog = await this.prisma.modelCatalog.findFirst({
        where: { connectionGroupId: connectionId, rawId },
        select: { metaJson: true },
      })
      completionLimit = coercePositive(parseMetaCompletionLimit(catalog?.metaJson) ?? 0)
    }

    if (!completionLimit) {
      const guessed = this.guessKnownCompletionLimit(provider, rawId)
      if (guessed) {
        completionLimit = guessed
      }
    }

    if (!completionLimit) {
      // 系统值 0 表示自动：由调用方按协议处理，不拿上下文总量充当生成上限。
      completionLimit = coercePositive(await this.getReasoningMaxOutputTokensDefault())
    }

    this.completionCache.set(cacheKey, completionLimit)
    return completionLimit > 0 ? completionLimit : null
  }

  invalidateCompletionLimitCache(connectionId?: number | null, rawModelId?: string | null) {
    this.invalidateCache(this.completionCache, connectionId, rawModelId)
  }
}
