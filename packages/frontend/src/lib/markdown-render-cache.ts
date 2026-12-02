import { createTtlCache } from '@aichat/shared/cache-utils'

export const MARKDOWN_HTML_LRU_MAX_ENTRIES = 200
const MARKDOWN_HTML_LRU_TTL_MS = 30 * 60 * 1000
const MAX_CACHEABLE_SOURCE_CHARS = 200_000

interface CachedRenderEntry {
  contentHtml: string
  reasoningHtml?: string | null
}

const htmlCache = createTtlCache<string, CachedRenderEntry>({
  ttlMs: MARKDOWN_HTML_LRU_TTL_MS,
  maxEntries: MARKDOWN_HTML_LRU_MAX_ENTRIES,
})

const buildKey = (content: string, reasoning?: string): string =>
  `${content}\u0000${reasoning ?? ''}`

export const getCachedMarkdownHtml = (request: {
  content: string
  reasoning?: string
  contentVersion: number
  reasoningVersion: number
  isStreaming?: boolean
}) => {
  if (request.isStreaming) return null
  const hit = htmlCache.get(buildKey(request.content, request.reasoning))
  if (!hit) return null
  return {
    contentHtml: hit.contentHtml,
    ...(hit.reasoningHtml !== undefined ? { reasoningHtml: hit.reasoningHtml } : {}),
    contentVersion: request.contentVersion,
    reasoningVersion: request.reasoningVersion,
  }
}

export const setCachedMarkdownHtml = (
  request: { content: string; reasoning?: string; isStreaming?: boolean },
  response: { contentHtml: string | null; reasoningHtml?: string | null; errored?: boolean },
): void => {
  if (request.isStreaming || response.errored || typeof response.contentHtml !== 'string') {
    return
  }
  const sourceChars = request.content.length + (request.reasoning?.length ?? 0)
  if (sourceChars > MAX_CACHEABLE_SOURCE_CHARS) return
  htmlCache.set(buildKey(request.content, request.reasoning), {
    contentHtml: response.contentHtml,
    ...(response.reasoningHtml !== undefined ? { reasoningHtml: response.reasoningHtml } : {}),
  })
}

export const clearMarkdownHtmlCache = (): void => {
  htmlCache.clear()
}
