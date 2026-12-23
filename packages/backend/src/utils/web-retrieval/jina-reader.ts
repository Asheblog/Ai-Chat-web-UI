/**
 * Jina Reader（r.jina.ai）云端读页回退。
 *
 * - 零本地浏览器/内存开销，仅一次 HTTPS 请求；
 * - 无 API Key 走公开限流（默认 20 RPM），有 API Key 走 Bearer 认证（免费 Key 500 RPM）；
 * - 绝不把 apiKey 写入日志或错误消息。
 */

import { combineAbortSignals } from '../abort-signal'
import { classifyChallenge } from './challenge'

export interface JinaReaderOptions {
  apiKey?: string
  maxContentLength: number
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
        message?: string
      }
      if (parsed && typeof parsed === 'object') {
        const payload = parsed.data && typeof parsed.data === 'object' ? parsed.data : parsed
        const content = typeof payload.content === 'string' ? payload.content.trim() : ''
        if (!content) {
          const msg = typeof parsed.message === 'string' && parsed.message.trim()
            ? parsed.message.trim().slice(0, 200)
            : 'Jina Reader response missing content'
          throw new JinaReaderError('JINA_PARSE_ERROR', msg)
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
      throw new JinaReaderError(
        'JINA_HTTP_ERROR',
        `Jina Reader HTTP ${response.status}${response.statusText ? `: ${response.statusText}` : ''}`,
        response.status,
      )
    }
    const contentType = (response.headers.get('content-type') || '').toLowerCase()
    const rawBody = await response.text()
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
