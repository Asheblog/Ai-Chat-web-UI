import { combineAbortSignals } from './abort-signal'
import { isDisallowedHostname } from './host-safety'

export const DEEPSEEK_SEARCH_ENDPOINT = 'https://api.deepseek.com/v1/tools/search'
export const DEEPSEEK_FETCH_ENDPOINT = 'https://api.deepseek.com/v1/tools/fetch'

const DEFAULT_TIMEOUT_MS = 20_000
const MAX_QUERY_CODE_POINTS = 10_000
const MAX_SEARCH_COUNT = 50
const MAX_IMAGE_URL_LENGTH = 8_192
const MAX_IMAGE_DECODED_BYTES = 32 * 1024 * 1024
const MAX_FETCH_URL_LENGTH = 8192

export type DeepSeekToolErrorCode =
  | 'MISSING_API_KEY'
  | 'INVALID_QUERY'
  | 'INVALID_IMAGE'
  | 'INVALID_REGION'
  | 'UNSUPPORTED_SCOPE'
  | 'INVALID_URL'
  | 'DISALLOWED_URL'
  | 'EMPTY_CONTENT'
  | 'INVALID_RESPONSE'
  | 'HTTP_ERROR'
  | 'TIMEOUT'
  | 'CANCELLED'
  | `HTTP_${number}`

export type DeepSeekSearchType = 'text' | 'text_to_image' | 'image_to_image'

export interface DeepSeekImageRegion {
  x_min?: number
  y_min?: number
  x_max?: number
  y_max?: number
}

export interface DeepSeekImageInput {
  url?: string
  base64?: string
  region?: DeepSeekImageRegion
}

export class DeepSeekToolError extends Error {
  readonly code: DeepSeekToolErrorCode
  readonly status?: number

  constructor(code: DeepSeekToolErrorCode, message: string, status?: number) {
    super(message)
    this.name = 'DeepSeekToolError'
    this.code = code
    this.status = status
  }
}

export interface DeepSeekSearchOptions {
  apiKey?: string
  limit: number
  type?: DeepSeekSearchType
  domains?: string[]
  scope?: string
  timeRange?: { start?: string; end?: string }
  image?: DeepSeekImageInput
  includeRawContent?: boolean
  /** 触发检索的用户原始问题（官方 ori_question，1-10000 字符），用于理解搜索意图。 */
  oriQuestion?: string
  signal?: AbortSignal
  timeoutMs?: number
}

export interface DeepSeekFetchOptions {
  apiKey?: string
  signal?: AbortSignal
  timeoutMs?: number
}

export interface DeepSeekFetchResult {
  title: string
  content: string
}

/** 独立的搜索结果形状，避免 HTTP 模块反向依赖搜索调度器。 */
export interface DeepSeekSearchHit {
  title: string
  url: string
  snippet?: string
  content?: string
  /** 图片搜索结果主图 URL（临时外链，有效期 7 天）或原图地址回退。 */
  imageUrl?: string
  /** 图片搜索结果缩略图 URL（临时外链，有效期 7 天）。 */
  thumbnailUrl?: string
  /** 官方 image.originurl 原始链接，不保证可访问。 */
  originImageUrl?: string
  /** 官方 image.image_alt 图片替代文本。 */
  imageAlt?: string
  /** 官方 rerank_score 排序分数（0-3）。 */
  rerankScore?: number
  /** 官方 date 字段（东八区 RFC 3339），未知时省略。 */
  publishedDate?: string
  /** 官方 site_name 字段，缺失时为 null。 */
  siteName?: string
  /** 官方 authority 字段（0-4，-1 表示未知）。 */
  authority?: number
}

const requireApiKey = (apiKey?: string): string => {
  const normalized = (apiKey || '').trim()
  if (!normalized) {
    throw new DeepSeekToolError('MISSING_API_KEY', 'DeepSeek API key is not configured')
  }
  return normalized
}

const clampLimit = (limit: number): number => {
  if (!Number.isFinite(limit)) return 4
  return Math.max(1, Math.min(MAX_SEARCH_COUNT, Math.floor(limit)))
}

const normalizeDomain = (value: string): string => {
  let normalized = (value || '').trim().toLowerCase()
  if (!normalized) return ''
  if (normalized.startsWith('*.')) normalized = normalized.slice(2)
  if (/^https?:\/\//i.test(normalized)) {
    try {
      normalized = new URL(normalized).hostname
    } catch {
      return ''
    }
  }
  normalized = normalized.split('/')[0]?.split(':')[0] || ''
  return normalized.replace(/^\.+|\.+$/g, '')
}

const normalizeDomains = (domains?: string[]): string[] =>
  Array.isArray(domains)
    ? Array.from(new Set(domains.map(normalizeDomain).filter(Boolean)))
    : []

const isAllowedResultUrl = (rawUrl: string, domains: string[]): boolean => {
  if (!rawUrl) return false
  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (parsed.username || parsed.password) return false
  if (domains.length === 0) return true
  const hostname = parsed.hostname.toLowerCase()
  return domains.some((domain) => hostname === domain || hostname.endsWith(`.${domain}`))
}

const assertWebScope = (scope?: string): void => {
  const normalized = (scope || '').trim().toLowerCase()
  if (!normalized) return
  if (normalized === 'webpage' || normalized === 'web') return
  throw new DeepSeekToolError(
    'UNSUPPORTED_SCOPE',
    `DeepSeek web search does not support the "${normalized}" scope`,
  )
}

const isAbortError = (error: unknown): boolean =>
  error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')

const mapStatusError = (status: number): DeepSeekToolError => {
  // 状态码语义见 https://api-docs.deepseek.com/zh-cn/guides/search/ 「错误」表
  const hint =
    status === 400
      ? 'DeepSeek rejected the request headers or body'
      : status === 401
        ? 'DeepSeek rejected the API key'
        : status === 402
          ? 'DeepSeek account balance is insufficient'
          : status === 403
            ? 'DeepSeek fetch was blocked by its security policy'
            : status === 404
              ? 'DeepSeek fetch could not extract usable page content'
              : status === 408
                ? 'DeepSeek timed out while reading the request body'
                : status === 413
                  ? 'DeepSeek request body exceeded its size limit'
                  : status === 429
                    ? 'DeepSeek search/fetch rate limit exceeded'
                    : status === 503
                      ? 'DeepSeek image preprocessing service is busy, please retry later'
                      : status >= 500
                        ? 'DeepSeek search/fetch service is unavailable'
                        : 'DeepSeek search/fetch request failed'
  // 不拼接上游 error.message：官方错误体可能原样回显 API Key（已有测试锁定该契约）
  return new DeepSeekToolError(
    `HTTP_${status}` as DeepSeekToolErrorCode,
    `${hint} (HTTP ${status})`,
    status,
  )
}

const postJson = async (
  endpoint: string,
  apiKey: string,
  body: Record<string, unknown>,
  options: { signal?: AbortSignal; timeoutMs?: number },
): Promise<unknown> => {
  if (options.signal?.aborted) {
    throw new DeepSeekToolError('CANCELLED', 'DeepSeek request was cancelled')
  }

  const timeoutMs = Math.max(1000, options.timeoutMs || DEFAULT_TIMEOUT_MS)
  const timeoutController = new AbortController()
  const timeoutId = setTimeout(() => timeoutController.abort(), timeoutMs)
  const combined = combineAbortSignals(options.signal, timeoutController.signal)

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify(body),
      signal: combined.signal,
    })
    if (!response.ok) {
      throw mapStatusError(response.status)
    }
    try {
      return await response.json()
    } catch (error) {
      if (options.signal?.aborted || timeoutController.signal.aborted || isAbortError(error)) {
        throw error
      }
      throw new DeepSeekToolError('INVALID_RESPONSE', 'DeepSeek returned an invalid JSON response')
    }
  } catch (error) {
    if (error instanceof DeepSeekToolError) throw error
    if (options.signal?.aborted) {
      throw new DeepSeekToolError('CANCELLED', 'DeepSeek request was cancelled')
    }
    if (timeoutController.signal.aborted || isAbortError(error)) {
      throw new DeepSeekToolError('TIMEOUT', `DeepSeek request timed out after ${timeoutMs}ms`)
    }
    throw new DeepSeekToolError('HTTP_ERROR', 'DeepSeek request failed before receiving a response')
  } finally {
    clearTimeout(timeoutId)
    combined.cleanup()
  }
}

const pickText = (value: unknown): string => (typeof value === 'string' ? value.trim() : '')

const countCodePoints = (value: string): number => Array.from(value).length

const pickHttpUrl = (value: unknown): string => {
  const text = pickText(value)
  if (!text) return ''
  try {
    const parsed = new URL(text)
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return ''
    if (parsed.username || parsed.password) return ''
    return text
  } catch {
    return ''
  }
}

const resolveSearchType = (options: DeepSeekSearchOptions): DeepSeekSearchType => {
  const normalizedScope = (options.scope || '').trim().toLowerCase()
  if (options.type) {
    if (normalizedScope && normalizedScope !== 'image') assertWebScope(normalizedScope)
    return options.type
  }
  if (options.image) return 'image_to_image'
  if (normalizedScope === 'image') return 'text_to_image'
  assertWebScope(normalizedScope)
  return 'text'
}

const validateImageRegion = (region: unknown): DeepSeekImageRegion | undefined => {
  if (region === undefined) return undefined
  if (!region || typeof region !== 'object' || Array.isArray(region)) {
    throw new DeepSeekToolError('INVALID_REGION', 'DeepSeek image.region must be an object')
  }
  const record = region as Record<string, unknown>
  const readCoord = (key: keyof DeepSeekImageRegion, fallback: number): number => {
    const raw = record[key]
    if (raw === undefined) return fallback
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0 || raw > 1) {
      throw new DeepSeekToolError(
        'INVALID_REGION',
        `DeepSeek image.region.${key} must be a number between 0 and 1`,
      )
    }
    return raw
  }
  const x_min = readCoord('x_min', 0)
  const y_min = readCoord('y_min', 0)
  const x_max = readCoord('x_max', 1)
  const y_max = readCoord('y_max', 1)
  if (x_max <= x_min || y_max <= y_min) {
    throw new DeepSeekToolError(
      'INVALID_REGION',
      'DeepSeek image.region requires x_max > x_min and y_max > y_min',
    )
  }
  return { x_min, y_min, x_max, y_max }
}

const buildValidatedImagePayload = (image: DeepSeekImageInput | undefined): Record<string, unknown> => {
  if (!image || typeof image !== 'object') {
    throw new DeepSeekToolError('INVALID_IMAGE', 'DeepSeek image_to_image requires an image object')
  }
  const rawUrl = pickText(image.url)
  const rawBase64 = typeof image.base64 === 'string' ? image.base64.trim() : ''
  if ((rawUrl && rawBase64) || (!rawUrl && !rawBase64)) {
    throw new DeepSeekToolError(
      'INVALID_IMAGE',
      'DeepSeek image_to_image requires exactly one of image.url or image.base64',
    )
  }
  const payload: Record<string, unknown> = {}
  if (rawUrl) {
    if (rawUrl.length > MAX_IMAGE_URL_LENGTH) {
      throw new DeepSeekToolError('INVALID_IMAGE', 'DeepSeek image.url exceeds 8192 characters')
    }
    let parsed: URL
    try {
      parsed = new URL(rawUrl)
    } catch {
      throw new DeepSeekToolError('INVALID_IMAGE', 'DeepSeek image.url must be a valid HTTP(S) URL')
    }
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
      throw new DeepSeekToolError('INVALID_IMAGE', 'DeepSeek image.url must be a valid HTTP(S) URL')
    }
    if (parsed.username || parsed.password) {
      throw new DeepSeekToolError('INVALID_IMAGE', 'DeepSeek image.url must not contain credentials')
    }
    if (isDisallowedHostname(parsed.hostname)) {
      throw new DeepSeekToolError(
        'DISALLOWED_URL',
        'Access to local/internal URLs is not allowed for security reasons',
      )
    }
    payload.url = rawUrl
  } else {
    if (/^data:/i.test(rawBase64)) {
      throw new DeepSeekToolError('INVALID_IMAGE', 'DeepSeek image.base64 must not include a data: prefix')
    }
    if (!rawBase64 || !/^[A-Za-z0-9+/]+={0,2}$/.test(rawBase64) || rawBase64.length % 4 === 1) {
      throw new DeepSeekToolError('INVALID_IMAGE', 'DeepSeek image.base64 is not valid standard Base64')
    }
    const padding = rawBase64.endsWith('==') ? 2 : rawBase64.endsWith('=') ? 1 : 0
    const decodedBytes = Math.floor((rawBase64.length * 3) / 4) - padding
    if (decodedBytes <= 0 || decodedBytes > MAX_IMAGE_DECODED_BYTES) {
      throw new DeepSeekToolError(
        'INVALID_IMAGE',
        'DeepSeek image.base64 decoded size must be within 32 MiB',
      )
    }
    payload.base64 = rawBase64
  }
  const region = validateImageRegion(image.region)
  if (region) payload.region = region
  return payload
}

export const buildDeepSeekTextQuery = (
  baseQuery: string,
  requestedDomains?: string[],
  timeRange?: { start?: string; end?: string },
): string => {
  const domains = normalizeDomains(requestedDomains)
  const clauses: string[] = []
  if (domains.length > 0) {
    clauses.push(domains.map((domain) => `site:${domain}`).join(' OR '))
  }
  if (timeRange?.start) clauses.push(`after:${timeRange.start}`)
  if (timeRange?.end) clauses.push(`before:${timeRange.end}`)
  if (clauses.length === 0) return baseQuery
  const combined = `${baseQuery} ${clauses.join(' ')}`
  return countCodePoints(combined) <= MAX_QUERY_CODE_POINTS ? combined : baseQuery
}

const extractTextFromImageContent = (value: unknown): string => {
  if (typeof value === 'string') return value.trim()
  if (!Array.isArray(value)) return ''
  return value
    .map((segment) => {
      if (!segment || typeof segment !== 'object') return ''
      const record = segment as Record<string, unknown>
      if (record.type !== 'text') return ''
      return pickText(record.text)
    })
    .filter(Boolean)
    .join('\n\n')
}

export const runDeepSeekSearch = async (
  query: string,
  options: DeepSeekSearchOptions,
): Promise<DeepSeekSearchHit[]> => {
  const apiKey = requireApiKey(options.apiKey)
  const searchType = resolveSearchType(options)
  const normalizedQuery = (query || '').trim()
  const queryCodePoints = countCodePoints(normalizedQuery)
  if (searchType === 'image_to_image') {
    if (normalizedQuery && queryCodePoints > MAX_QUERY_CODE_POINTS) {
      throw new DeepSeekToolError(
        'INVALID_QUERY',
        `DeepSeek query must contain 1-${MAX_QUERY_CODE_POINTS} Unicode characters`,
      )
    }
  } else if (!normalizedQuery || queryCodePoints > MAX_QUERY_CODE_POINTS) {
    throw new DeepSeekToolError(
      'INVALID_QUERY',
      `DeepSeek query must contain 1-${MAX_QUERY_CODE_POINTS} Unicode characters`,
    )
  }

  if (searchType !== 'image_to_image' && options.image !== undefined) {
    throw new DeepSeekToolError(
      'INVALID_IMAGE',
      `DeepSeek ${searchType} search does not accept image input`,
    )
  }

  const domains = normalizeDomains(options.domains)
  const oriQuestion = (options.oriQuestion || '').trim()
  const limit = clampLimit(options.limit)
  const payload: Record<string, unknown> = {
    count: limit,
    need_content: Boolean(options.includeRawContent),
  }
  if (searchType !== 'text') {
    payload.type = searchType
  }
  if (searchType === 'text') {
    payload.query = buildDeepSeekTextQuery(normalizedQuery, options.domains, options.timeRange)
  } else if (searchType === 'text_to_image') {
    payload.query = normalizedQuery
  } else {
    payload.image = buildValidatedImagePayload(options.image)
    if (normalizedQuery) payload.query = normalizedQuery
  }
  // 官方 ori_question 为可选 1-10000 字符；超出范围时省略而不是截断成另一个意图
  if (oriQuestion && countCodePoints(oriQuestion) <= MAX_QUERY_CODE_POINTS) {
    payload.ori_question = oriQuestion
  }
  const data = await postJson(DEEPSEEK_SEARCH_ENDPOINT, apiKey, payload, {
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  })

  const results = (data as { results?: unknown })?.results
  if (!Array.isArray(results)) {
    throw new DeepSeekToolError('INVALID_RESPONSE', 'DeepSeek search response is missing results')
  }

  const isImageSearch = searchType !== 'text'
  const seen = new Set<string>()
  const hits: DeepSeekSearchHit[] = []
  for (const rawItem of results) {
    if (!rawItem || typeof rawItem !== 'object') continue
    const item = rawItem as Record<string, unknown>
    const imageObj =
      item.image && typeof item.image === 'object' && !Array.isArray(item.image)
        ? (item.image as Record<string, unknown>)
        : null
    const originImageUrl = imageObj ? pickHttpUrl(imageObj.originurl) : ''
    const tempImageUrl = imageObj ? pickHttpUrl(imageObj.url) : ''
    const tempThumbnailUrl = imageObj ? pickHttpUrl(imageObj.thumbnail_url) : ''
    const imageAlt = imageObj ? pickText(imageObj.image_alt) : ''
    const imageUrl = tempImageUrl || originImageUrl || tempThumbnailUrl
    const thumbnailUrl = tempThumbnailUrl || tempImageUrl || originImageUrl
    const url = pickText(item.url) || imageUrl
    const dedupeKey = isImageSearch ? `${url}::${imageUrl}` : url
    if (!isAllowedResultUrl(url, domains) || seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    const snippet = pickText(item.summary) || pickText(item.snippet)
    const content = isImageSearch
      ? extractTextFromImageContent(item.content)
      : pickText(item.content)
    const publishedDate = pickText(item.date)
    const siteName = pickText(item.site_name)
    const rawAuthority = item.authority
    const authority =
      typeof rawAuthority === 'number' && Number.isFinite(rawAuthority) && rawAuthority >= 0
        ? rawAuthority
        : undefined
    const rawRerankScore = item.rerank_score
    const rerankScore =
      typeof rawRerankScore === 'number' && Number.isFinite(rawRerankScore) && rawRerankScore >= 0
        ? rawRerankScore
        : undefined
    hits.push({
      title: pickText(item.title) || url || 'Untitled',
      url,
      snippet,
      ...(imageUrl ? { imageUrl } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      ...(originImageUrl ? { originImageUrl } : {}),
      ...(imageAlt ? { imageAlt } : {}),
      ...(rerankScore !== undefined ? { rerankScore } : {}),
      ...(content ? { content } : {}),
      ...(publishedDate ? { publishedDate } : {}),
      ...(siteName ? { siteName } : {}),
      ...(authority !== undefined ? { authority } : {}),
    })
    if (hits.length >= limit) break
  }
  return hits
}

const validateFetchUrl = (url: string): string => {
  const raw = (url || '').trim()
  if (!/^https?:\/\//i.test(raw) || raw.length > MAX_FETCH_URL_LENGTH) {
    throw new DeepSeekToolError('INVALID_URL', 'DeepSeek fetch requires a valid HTTP(S) URL')
  }
  let parsed: URL
  try {
    parsed = new URL(raw)
  } catch {
    throw new DeepSeekToolError('INVALID_URL', 'DeepSeek fetch requires a valid HTTP(S) URL')
  }
  if (parsed.username || parsed.password) {
    throw new DeepSeekToolError('INVALID_URL', 'DeepSeek fetch URL must not contain credentials')
  }
  if (isDisallowedHostname(parsed.hostname)) {
    throw new DeepSeekToolError(
      'DISALLOWED_URL',
      'Access to local/internal URLs is not allowed for security reasons',
    )
  }
  return parsed.toString()
}

export const runDeepSeekFetch = async (
  url: string,
  options: DeepSeekFetchOptions,
): Promise<DeepSeekFetchResult> => {
  const apiKey = requireApiKey(options.apiKey)
  const validatedUrl = validateFetchUrl(url)
  const data = await postJson(DEEPSEEK_FETCH_ENDPOINT, apiKey, { url: validatedUrl }, {
    signal: options.signal,
    timeoutMs: options.timeoutMs,
  })
  if (!data || typeof data !== 'object') {
    throw new DeepSeekToolError('INVALID_RESPONSE', 'DeepSeek fetch response is invalid')
  }
  const record = data as Record<string, unknown>
  const content = pickText(record.content)
  const title = pickText(record.title)
  if (!content) {
    throw new DeepSeekToolError('EMPTY_CONTENT', 'DeepSeek fetch returned no readable content')
  }
  return { title, content }
}
