/**
 * 用量数字归一：只认 provider 真的返回过的字段。
 *
 * 「没返回用量」与「显式返回 0」是两件事：
 * - 没有 usage、或 usage 里没有任何数字字段 → null（这一轮没有用量证据，不进入累计）
 * - usage 里显式写了 0 → 数字 0（真实快照，按 0 记录）
 * 计费口径不变：调用方仍按既有规则决定用 provider 值还是本地 fallback。
 */

export type UsageNumbers = {
  prompt: number
  completion: number
  total: number
  cacheHit: number
  cacheMiss: number
  cacheCreation?: number
}

export type NormalizedCacheMetrics = {
  prompt_cache_hit_tokens?: number
  prompt_cache_miss_tokens?: number
  cached_tokens?: number
  cache_read_input_tokens?: number
  cache_creation_input_tokens?: number
}

const USAGE_NUMBER_KEYS = [
  'prompt_tokens',
  'input_tokens',
  'promptTokenCount',
  'completion_tokens',
  'output_tokens',
  'candidatesTokenCount',
  'total_tokens',
  'totalTokenCount',
  'prompt_cache_hit_tokens',
  'prompt_cache_miss_tokens',
  'cached_tokens',
  'cache_read_input_tokens',
  'cache_creation_input_tokens',
  'cachedContentTokenCount',
] as const

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const readNumber = (value: unknown): number => {
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : 0
}

/** 网关常把用量写成字符串："12" 也算真实返回，但缺字段仍算未返回 */
const isNumericValue = (value: unknown): boolean => {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value === 'string' && value.trim() !== '') return Number.isFinite(Number(value))
  return false
}

const readOptionalNonNegativeNumber = (value: unknown): number | null => {
  if (!isNumericValue(value)) return null
  const num = Number(value)
  return num >= 0 ? num : null
}

type ParsedUsageDetail = {
  numbers: UsageNumbers
  cacheMetrics: NormalizedCacheMetrics
}

const parseUsageDetail = (usage: unknown): ParsedUsageDetail | null => {
  if (!isRecord(usage)) return null

  const promptDetails = isRecord(usage.prompt_tokens_details) ? usage.prompt_tokens_details : null
  const inputDetails = isRecord(usage.input_tokens_details) ? usage.input_tokens_details : null

  const hasAnyNumberField =
    USAGE_NUMBER_KEYS.some((key) => isNumericValue(usage[key])) ||
    isNumericValue(promptDetails?.cached_tokens) ||
    isNumericValue(inputDetails?.cached_tokens)

  if (!hasAnyNumberField) return null

  const rawPromptTokens = readOptionalNonNegativeNumber(usage.prompt_tokens)
  const rawInputTokens = readOptionalNonNegativeNumber(usage.input_tokens)
  const rawGeminiPrompt = readOptionalNonNegativeNumber(usage.promptTokenCount)
  const rawPrompt = rawPromptTokens ?? rawInputTokens ?? rawGeminiPrompt

  const rawCompletion =
    readOptionalNonNegativeNumber(usage.completion_tokens) ??
    readOptionalNonNegativeNumber(usage.output_tokens) ??
    readOptionalNonNegativeNumber(usage.candidatesTokenCount)

  const rawTotal =
    readOptionalNonNegativeNumber(usage.total_tokens) ??
    readOptionalNonNegativeNumber(usage.totalTokenCount)

  const rawCacheRead = readOptionalNonNegativeNumber(usage.cache_read_input_tokens)
  const rawCacheCreation = readOptionalNonNegativeNumber(usage.cache_creation_input_tokens)
  const rawPromptDetailsCached = readOptionalNonNegativeNumber(promptDetails?.cached_tokens)
  const rawInputDetailsCached = readOptionalNonNegativeNumber(inputDetails?.cached_tokens)
  const rawTopCachedTokens = readOptionalNonNegativeNumber(usage.cached_tokens)
  const rawGeminiCached = readOptionalNonNegativeNumber(usage.cachedContentTokenCount)
  const rawDeepseekHit = readOptionalNonNegativeNumber(usage.prompt_cache_hit_tokens)
  const rawDeepseekMiss = readOptionalNonNegativeNumber(usage.prompt_cache_miss_tokens)

  // Anthropic 原生 usage 的 input_tokens 不包含 cache_read_input_tokens / cache_creation_input_tokens
  const isRawAnthropicPrompt =
    rawPromptTokens === null &&
    rawInputTokens !== null &&
    (rawCacheRead !== null || rawCacheCreation !== null)
  const prompt = isRawAnthropicPrompt
    ? rawInputTokens + (rawCacheRead ?? 0) + (rawCacheCreation ?? 0)
    : (rawPrompt ?? 0)

  const completion = rawCompletion ?? 0
  const total = rawTotal ?? (prompt + completion)

  const explicitHit =
    rawDeepseekHit ??
    rawCacheRead ??
    rawPromptDetailsCached ??
    rawInputDetailsCached ??
    rawTopCachedTokens ??
    rawGeminiCached

  const cacheHit = explicitHit ?? 0
  const cacheMiss =
    rawDeepseekMiss !== null
      ? rawDeepseekMiss
      : explicitHit !== null && rawPrompt !== null
        ? Math.max(0, prompt - cacheHit)
        : rawCacheCreation !== null && rawPrompt !== null
          ? Math.max(0, prompt)
          : 0

  const numbers: UsageNumbers = {
    prompt,
    completion,
    total,
    cacheHit,
    cacheMiss,
    ...(rawCacheCreation !== null ? { cacheCreation: rawCacheCreation } : {}),
  }

  const cacheMetrics: NormalizedCacheMetrics = {}
  const hasAnyCacheSignal =
    explicitHit !== null ||
    rawDeepseekMiss !== null ||
    rawCacheCreation !== null
  if (hasAnyCacheSignal) {
    if (explicitHit !== null || rawDeepseekMiss !== null || (rawCacheCreation !== null && rawPrompt !== null)) {
      cacheMetrics.prompt_cache_hit_tokens = cacheHit
      cacheMetrics.prompt_cache_miss_tokens = cacheMiss
    }
    const unifiedCached =
      rawPromptDetailsCached ??
      rawInputDetailsCached ??
      rawTopCachedTokens ??
      rawCacheRead ??
      rawGeminiCached ??
      rawDeepseekHit
    if (unifiedCached !== null) {
      cacheMetrics.cached_tokens = unifiedCached
    }
    if (rawCacheRead !== null) {
      cacheMetrics.cache_read_input_tokens = rawCacheRead
    }
    if (rawCacheCreation !== null) {
      cacheMetrics.cache_creation_input_tokens = rawCacheCreation
    }
  }

  return { numbers, cacheMetrics }
}

export const readUsageNumbers = (usage: unknown): UsageNumbers | null =>
  parseUsageDetail(usage)?.numbers ?? null

export const extractCacheMetrics = (usage: unknown): NormalizedCacheMetrics =>
  parseUsageDetail(usage)?.cacheMetrics ?? {}

export const normalizeProviderUsagePayload = (usage: unknown): Record<string, any> | null => {
  if (!isRecord(usage)) return null
  const parsed = parseUsageDetail(usage)
  if (!parsed) return { ...usage }
  return {
    ...usage,
    ...(usage.prompt_tokens === undefined ? { prompt_tokens: parsed.numbers.prompt } : {}),
    ...(usage.completion_tokens === undefined ? { completion_tokens: parsed.numbers.completion } : {}),
    ...(usage.total_tokens === undefined ? { total_tokens: parsed.numbers.total } : {}),
    ...parsed.cacheMetrics,
  }
}

/** 逐轮累计：每轮只加一次快照，缺失用量的轮次直接跳过，不按 0 计入 */
export const addUsageNumbers = (
  base: UsageNumbers | null,
  next: UsageNumbers | null,
): UsageNumbers | null => {
  if (!next) return base
  if (!base) return { ...next }
  const hasCacheCreation = base.cacheCreation !== undefined || next.cacheCreation !== undefined
  return {
    prompt: base.prompt + next.prompt,
    completion: base.completion + next.completion,
    total: base.total + next.total,
    cacheHit: base.cacheHit + next.cacheHit,
    cacheMiss: base.cacheMiss + next.cacheMiss,
    ...(hasCacheCreation
      ? { cacheCreation: (base.cacheCreation ?? 0) + (next.cacheCreation ?? 0) }
      : {}),
  }
}

export const isUsageNumbersNonZero = (usage: UsageNumbers | null): boolean =>
  usage != null && (usage.prompt > 0 || usage.completion > 0 || usage.total > 0)
