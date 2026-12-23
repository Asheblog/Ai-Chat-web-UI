/**
 * Jina Reader（r.jina.ai）云端读页回退。
 *
 * - 使用 HTTPS 请求，不启动本地浏览器；
 * - 可使用公开配额，或使用 API Key 进行 Bearer 认证；
 * - 绝不把 apiKey 写入日志或错误消息。
 */

import { combineAbortSignals } from '../abort-signal'
import { classifyChallenge } from './challenge'
import { DEFAULT_MAX_BODY_BYTES, readResponseBufferWithLimit } from './response-body'

export interface JinaReaderOptions {
  apiKey?: string
  maxContentLength: number
  maxBodyBytes?: number
  freshness?: 'default' | 'current'
  timeoutMs: number
  signal?: AbortSignal
  fetchImpl?: typeof fetch
  endpoint?: string
}

export interface JinaReaderSuccess {
  title: string
  finalUrl: string
  content: string
  excerpt?: string
}

export class JinaReaderError extends Error {
  readonly code: 'JINA_HTTP_ERROR' | 'JINA_EMPTY' | 'JINA_CHALLENGE' | 'JINA_PARSE_ERROR'
  readonly httpStatus?: number

  constructor(code: JinaReaderError['code'], message: string, httpStatus?: number) {
    super(message)
    this.name = 'JinaReaderError'
    this.code = code
    this.httpStatus = httpStatus
  }
}

const JINA_MIN_CONTENT_CHARS = 40

const normalizeWhitespace = (text: string, maxContentLength: number): string => {
  let normalized = (text || '')
    .replace(/\u00A0/g, ' ')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (normalized.length > maxContentLength) {
    normalized = normalized.slice(0, maxContentLength) + '\n\n[内容已截断，原文过长...]'
  }
  return normalized
}

const extractJinaPayload = (rawBody: string, contentType: string): { title: string; finalUrl: string; content: string; excerpt?: string } => {
  const trimmed = (rawBody || '').trim()
  if (!trimmed) throw new JinaReaderError('JINA_EMPTY', 'Jina Reader returned empty response')

  if (contentType.includes('json') || trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed) as {
        data?: { title?: string; url?: string; content?: string; description?: string }
        title?: string
        url?: string
        content?: string
        description?: string
      }
      if (parsed && typeof parsed === 'object') {
        const payload = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed
        const content = typeof payload.content === 'string' ? payload.content.trim() : ''
        if (!content) {
          throw new JinaReaderError('JINA_PARSE_ERROR', 'Jina Reader response missing content')
        }
        return {
          title: typeof payload.title === 'string' ? payload.title.trim() : '',
          finalUrl: typeof payload.url === 'string' ? payload.url.trim() : '',
          content,
          ...(typeof payload.description === 'string' && payload.description.trim()
            ? { excerpt: payload.description.trim().slice(0, 220) }
            : {}),
        }
      }
    } catch (error) {
      if (error instanceof JinaReaderError) throw error
      throw new JinaReaderError('JINA_PARSE_ERROR', 'Failed to parse Jina Reader JSON response')
    }
  }

  return {
    title: '',
    finalUrl: '',
    content: trimmed,
  }
}

export async function fetchWithJinaReader(
  targetUrl: string,
  options: JinaReaderOptions,
): Promise<JinaReaderSuccess> {
  const fetchImpl = options.fetchImpl ?? fetch
  const baseEndpoint = (options.endpoint || 'https://r.jina.ai').replace(/\/+$/, '')
  const requestUrl = `${baseEndpoint}/${targetUrl}`
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), Math.max(1, options.timeoutMs))
  timeoutId.unref?.()
  const combined = combineAbortSignals(controller.signal, options.signal)

  const headers: Record<string, string> = {
    Accept: 'application/json',
    'X-Return-Format': 'markdown',
  }
  if (options.freshness === 'current') headers['X-No-Cache'] = 'true'
  const apiKey = (options.apiKey || '').trim()
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }

  try {
    const response = await fetchImpl(requestUrl, {
      method: 'GET',
      headers,
      signal: combined.signal,
    })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      throw new JinaReaderError(
        'JINA_HTTP_ERROR',
        `Jina Reader HTTP ${response.status}`,
        response.status,
      )
    }
    const contentType = (response.headers.get('content-type') || '').toLowerCase()
    const rawBody = (await readResponseBufferWithLimit(
      response, options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES, combined.signal,
    )).toString('utf8')
    const extracted = extractJinaPayload(rawBody, contentType)
    const content = normalizeWhitespace(extracted.content, Math.max(JINA_MIN_CONTENT_CHARS, options.maxContentLength))
    if (content.length < JINA_MIN_CONTENT_CHARS) {
      throw new JinaReaderError('JINA_EMPTY', 'Jina Reader returned content that is too short')
    }
    const challenge = classifyChallenge({ html: content, status: response.status, url: extracted.finalUrl || targetUrl })
    if (challenge.isChallenge) {
      throw new JinaReaderError('JINA_CHALLENGE', 'Jina Reader returned a challenge page')
    }
    return {
      title: extracted.title,
      finalUrl: extracted.finalUrl || targetUrl,
      content,
      ...(extracted.excerpt ? { excerpt: extracted.excerpt } : {}),
    }
  } finally {
    clearTimeout(timeoutId)
    combined.cleanup()
  }
}
