/**
 * YouTube 专用读页通道（Data API v3 + Supadata 字幕 + 本地磁盘缓存）。
 *
 * 目标：
 * - 频道 / 播放列表：走官方 YouTube Data API v3，翻页突破 RSS 15 条上限；
 * - 单视频 / 直播回放：Data API v3 取元数据与章节，Supadata 取完整字幕（默认 mode=native，不触发按分钟计费的 AI 转写）；
 * - 不拦截 /feeds/videos.xml（RSS 继续由原生 feed 引擎处理）；
 * - 所有密钥绝不进入缓存键、日志或错误消息。
 */

import { combineAbortSignals } from '../abort-signal'
import { DEFAULT_MAX_BODY_BYTES, readResponseBufferWithLimit } from './response-body'
import type { UrlReadErrorCode, UrlReadResult } from './types'
import {
  YOUTUBE_LISTING_CACHE_TTL_MS,
  YOUTUBE_VIDEO_CACHE_TTL_MS,
  YOUTUBE_VIDEO_NO_TRANSCRIPT_TTL_MS,
  YoutubeDiskCache,
} from './youtube-cache'

export type YoutubeTarget =
  | { kind: 'video'; videoId: string; normalizedUrl: string }
  | { kind: 'playlist'; playlistId: string; normalizedUrl: string }
  | { kind: 'channel'; channelId?: string; handle?: string; username?: string; normalizedUrl: string }

export interface YoutubeReadOptions {
  youtubeApiKey?: string
  supadataApiKey?: string
  supadataAllowAuto?: boolean
  maxContentLength: number
  maxBodyBytes?: number
  freshness?: 'default' | 'current'
  cacheDir?: string
  signal?: AbortSignal
  timeoutMs: number
  fetchImpl?: typeof fetch
  now?: () => number
}

export interface YoutubeReadOutcome {
  status: 'success' | 'skipped' | 'error'
  result?: UrlReadResult
  reason?: string
  errorCode?: UrlReadErrorCode
  cacheHit?: boolean
}

const YOUTUBE_API_BASE = 'https://www.googleapis.com/youtube/v3'
const SUPADATA_API_BASE = 'https://api.supadata.ai/v1'
const VIDEO_ID_RE = /^[A-Za-z0-9_-]{11}$/
const MAX_PLAYLIST_PAGES = 3
const PLAYLIST_PAGE_SIZE = 50
const SUPADATA_POLL_INTERVAL_MS = 2_000

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
])

const CHANNEL_TRAILING_SECTIONS = new Set(['videos', 'streams', 'live', 'shorts', 'about', 'featured', 'playlists'])

const normalizeInputUrl = (rawUrl: string): URL | null => {
  try {
    return new URL(rawUrl.trim())
  } catch {
    return null
  }
}

export function parseYoutubeTarget(rawUrl: string): YoutubeTarget | null {
  const parsed = normalizeInputUrl(rawUrl)
  if (!parsed) return null
  const host = parsed.hostname.toLowerCase()
  const pathname = parsed.pathname || '/'

  // 绝不拦截 RSS/Atom feed 与搜索结果页
  if (/^\/feeds\//i.test(pathname) || pathname.toLowerCase() === '/results') {
    return null
  }

  if (host === 'youtu.be') {
    const id = pathname.replace(/^\/+/, '').split('/')[0] || ''
    if (VIDEO_ID_RE.test(id)) {
      return {
        kind: 'video',
        videoId: id,
        normalizedUrl: `https://www.youtube.com/watch?v=${id}`,
      }
    }
    return null
  }

  if (!YOUTUBE_HOSTS.has(host)) return null

  // 单视频：/watch?v=<id>
  if (pathname === '/watch' || pathname === '/watch/') {
    const v = parsed.searchParams.get('v') || ''
    if (VIDEO_ID_RE.test(v)) {
      return {
        kind: 'video',
        videoId: v,
        normalizedUrl: `https://www.youtube.com/watch?v=${v}`,
      }
    }
    return null
  }

  // /live/<id>, /shorts/<id>, /embed/<id>
  const videoPrefixMatch = pathname.match(/^\/(?:live|shorts|embed)\/([^/?#]+)/i)
  if (videoPrefixMatch) {
    const id = videoPrefixMatch[1] || ''
    if (VIDEO_ID_RE.test(id)) {
      return {
        kind: 'video',
        videoId: id,
        normalizedUrl: `https://www.youtube.com/watch?v=${id}`,
      }
    }
    return null
  }

  // 播放列表：/playlist?list=<id>
  if (pathname === '/playlist' || pathname === '/playlist/') {
    const listId = parsed.searchParams.get('list') || ''
    if (/^[A-Za-z0-9_-]{10,64}$/.test(listId)) {
      return {
        kind: 'playlist',
        playlistId: listId,
        normalizedUrl: `https://www.youtube.com/playlist?list=${listId}`,
      }
    }
    return null
  }

  // 频道：/channel/<id>
  const channelIdMatch = pathname.match(/^\/channel\/([^/?#]+)/i)
  if (channelIdMatch) {
    const channelId = channelIdMatch[1] || ''
    if (/^UC[A-Za-z0-9_-]{10,}$/.test(channelId)) {
      return {
        kind: 'channel',
        channelId,
        normalizedUrl: `https://www.youtube.com/channel/${channelId}`,
      }
    }
    return null
  }

  // 频道：/@<handle>（支持中文与 URL 编码，忽略尾部 /videos /about 等分段）
  const handleMatch = pathname.match(/^\/@([^/?#]+)/)
  if (handleMatch) {
    const rawHandle = handleMatch[1] || ''
    let decoded = rawHandle
    try {
      decoded = decodeURIComponent(rawHandle)
    } catch {
      decoded = rawHandle
    }
    const handle = decoded.trim()
    if (handle) {
      return {
        kind: 'channel',
        handle,
        normalizedUrl: `https://www.youtube.com/@${encodeURIComponent(handle)}`,
      }
    }
    return null
  }

  // 频道：/user/<username> 或 /c/<legacyName>
  const userMatch = pathname.match(/^\/(?:user|c)\/([^/?#]+)/i)
  if (userMatch) {
    const username = (userMatch[1] || '').trim()
    if (username) {
      return {
        kind: 'channel',
        username,
        normalizedUrl: `https://www.youtube.com/user/${username}`,
      }
    }
  }

  // 忽略保留分段检查（避免把未知子路径误判）
  if (CHANNEL_TRAILING_SECTIONS.has(pathname.replace(/^\/+|\/+$/g, '').toLowerCase())) {
    return null
  }

  return null
}

export function formatIsoDuration(iso: string | undefined): string {
  if (!iso) return ''
  const match = iso.match(/^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i)
  if (!match) return iso
  const days = Number(match[1] || 0)
  const hours = Number(match[2] || 0) + days * 24
  const minutes = Number(match[3] || 0)
  const seconds = Number(match[4] || 0)
  const pad = (n: number) => String(n).padStart(2, '0')
  if (hours > 0) return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
  return `${pad(minutes)}:${pad(seconds)}`
}

export function formatTimestamp(ms: number): string {
  const totalSeconds = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(totalSeconds / 3600)
  const minutes = Math.floor((totalSeconds % 3600) / 60)
  const seconds = totalSeconds % 60
  const pad = (n: number) => String(n).padStart(2, '0')
  if (hours > 0) return `${pad(hours)}:${pad(minutes)}:${pad(seconds)}`
  return `${pad(minutes)}:${pad(seconds)}`
}

interface SupadataSegment {
  text?: string
  offset?: number
  duration?: number
}

interface SupadataTranscriptPayload {
  content?: SupadataSegment[] | string
  lang?: string
  availableLangs?: string[]
  jobId?: string
  status?: 'queued' | 'active' | 'completed' | 'failed'
}

export function formatTranscriptContent(payload: SupadataTranscriptPayload): string {
  const content = payload.content
  if (!content) return ''
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  const segments = content
    .map((seg) => ({
      text: (seg?.text || '').replace(/\s+/g, ' ').trim(),
      offset: typeof seg?.offset === 'number' ? seg.offset : 0,
    }))
    .filter((seg) => seg.text.length > 0)
  if (segments.length === 0) return ''

  const paragraphs: string[] = []
  let bufferTexts: string[] = []
  let bufferStartMs = segments[0]?.offset ?? 0
  let lastOffsetMs = bufferStartMs
  let bufferChars = 0

  const flush = () => {
    if (bufferTexts.length === 0) return
    paragraphs.push(`[${formatTimestamp(bufferStartMs)}] ${bufferTexts.join(' ')}`)
    bufferTexts = []
    bufferChars = 0
  }

  for (const seg of segments) {
    const gap = seg.offset - lastOffsetMs
    if (bufferTexts.length > 0 && (bufferChars >= 400 || gap >= 45_000)) {
      flush()
      bufferStartMs = seg.offset
    }
    if (bufferTexts.length === 0) {
      bufferStartMs = seg.offset
    }
    bufferTexts.push(seg.text)
    bufferChars += seg.text.length + 1
    lastOffsetMs = seg.offset
  }
  flush()
  return paragraphs.join('\n\n')
}

const normalizeText = (value: string, maxLength: number): string => {
  let text = (value || '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (text.length > maxLength) {
    text = `${text.slice(0, maxLength)}\n\n[内容已截断，原文过长...]`
  }
  return text
}

export class YoutubeApiError extends Error {
  readonly status: number
  readonly code: string
  readonly retryable: boolean

  constructor(message: string, status: number, code = 'YOUTUBE_API_ERROR') {
    super(message)
    this.name = 'YoutubeApiError'
    this.status = status
    this.code = code
    this.retryable = status === 429 || status >= 500
  }
}

interface YoutubeProvider {
  fetchImpl: typeof fetch
  maxBodyBytes: number
}

async function fetchJsonWithTimeout<T>(
  provider: YoutubeProvider,
  url: string,
  init: RequestInit,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ status: number; data: T }> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), Math.max(1, timeoutMs))
  timeoutId.unref?.()
  const combined = combineAbortSignals(controller.signal, signal)
  try {
    const response = await provider.fetchImpl(url, { ...init, signal: combined.signal })
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined)
      return { status: response.status, data: {} as T }
    }
    const text = (await readResponseBufferWithLimit(response, provider.maxBodyBytes, combined.signal)).toString('utf8')
    let parsed: T
    try {
      parsed = text ? (JSON.parse(text) as T) : ({} as T)
    } catch {
      parsed = {} as T
    }
    return { status: response.status, data: parsed }
  } finally {
    clearTimeout(timeoutId)
    combined.cleanup()
  }
}

const waitWithSignal = async (ms: number, signal?: AbortSignal): Promise<void> => {
  if (signal?.aborted) return
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    await new Promise<void>((resolve, reject) => {
      const onAbort = () => reject(signal?.reason)
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      timer.unref?.()
    })
  } finally {
    if (timer) clearTimeout(timer)
  }
}

interface ChannelApiResponse {
  items?: Array<{
    id?: string
    snippet?: {
      title?: string
      description?: string
      customUrl?: string
      thumbnails?: Record<string, { url?: string }>
    }
    contentDetails?: {
      relatedPlaylists?: { uploads?: string }
    }
  }>
}

interface PlaylistApiResponse {
  items?: Array<{
    id?: string
    snippet?: { title?: string; description?: string; channelTitle?: string }
  }>
}

interface PlaylistItemsApiResponse {
  items?: Array<{
    snippet?: {
      title?: string
      description?: string
      publishedAt?: string
      channelTitle?: string
      resourceId?: { videoId?: string }
      thumbnails?: Record<string, { url?: string }>
    }
    contentDetails?: { videoId?: string; videoPublishedAt?: string }
  }>
  nextPageToken?: string
}

interface VideoApiResponse {
  items?: Array<{
    id?: string
    snippet?: {
      title?: string
      description?: string
      channelTitle?: string
      channelId?: string
      publishedAt?: string
      thumbnails?: Record<string, { url?: string }>
    }
    contentDetails?: { duration?: string }
    statistics?: { viewCount?: string; likeCount?: string; commentCount?: string }
  }>
}

interface OEmbedResponse {
  title?: string
  author_name?: string
  thumbnail_url?: string
}

const pickThumbnail = (thumbnails?: Record<string, { url?: string }>): string | undefined =>
  thumbnails?.maxres?.url || thumbnails?.high?.url || thumbnails?.medium?.url || thumbnails?.default?.url

const createYoutubeApiError = (status: number): YoutubeApiError =>
  new YoutubeApiError(`YouTube API 失败：HTTP ${status}`, status)

const fetchChannelPlaylistId = async (
  target: Extract<YoutubeTarget, { kind: 'channel' }>,
  apiKey: string,
  provider: YoutubeProvider,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ channelTitle: string; channelId: string; uploadsPlaylistId: string }> => {
  const params = new URLSearchParams({ part: 'snippet,contentDetails', key: apiKey })
  if (target.channelId) {
    params.set('id', target.channelId)
  } else if (target.handle) {
    params.set('forHandle', `@${target.handle.replace(/^@+/, '')}`)
  } else if (target.username) {
    params.set('forUsername', target.username)
  }

  let response = await fetchJsonWithTimeout<ChannelApiResponse>(
    provider,
    `${YOUTUBE_API_BASE}/channels?${params.toString()}`,
    { method: 'GET', headers: { Accept: 'application/json' } },
    timeoutMs,
    signal,
  )
  // 某些 handle 不带 @ 也能命中，做一次兼容回退
  if (response.status === 200 && (!response.data.items || response.data.items.length === 0) && target.handle) {
    params.set('forHandle', target.handle.replace(/^@+/, ''))
    response = await fetchJsonWithTimeout<ChannelApiResponse>(
      provider,
      `${YOUTUBE_API_BASE}/channels?${params.toString()}`,
      { method: 'GET', headers: { Accept: 'application/json' } },
      timeoutMs,
      signal,
    )
  }
  if (response.status !== 200) {
    throw createYoutubeApiError(response.status)
  }
  const item = response.data.items?.[0]
  if (!item) {
    throw new YoutubeApiError('未找到对应的 YouTube 频道', 404, 'CHANNEL_NOT_FOUND')
  }
  const channelId = item.id || target.channelId || ''
  const uploadsPlaylistId = item.contentDetails?.relatedPlaylists?.uploads || (channelId.startsWith('UC') ? `UU${channelId.slice(2)}` : '')
  if (!uploadsPlaylistId) {
    throw new YoutubeApiError('无法解析频道上传列表 ID', 404, 'UPLOADS_NOT_FOUND')
  }
  return {
    channelTitle: item.snippet?.title || channelId,
    channelId,
    uploadsPlaylistId,
  }
}

const fetchPlaylistItems = async (
  playlistId: string,
  apiKey: string,
  provider: YoutubeProvider,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<Array<{ videoId: string; title: string; publishedAt: string; description: string }>> => {
  const collected: Array<{ videoId: string; title: string; publishedAt: string; description: string }> = []
  let pageToken = ''
  for (let page = 0; page < MAX_PLAYLIST_PAGES; page += 1) {
    const params = new URLSearchParams({
      part: 'snippet,contentDetails',
      playlistId,
      maxResults: String(PLAYLIST_PAGE_SIZE),
      key: apiKey,
    })
    if (pageToken) params.set('pageToken', pageToken)
    const response = await fetchJsonWithTimeout<PlaylistItemsApiResponse>(
      provider,
      `${YOUTUBE_API_BASE}/playlistItems?${params.toString()}`,
      { method: 'GET', headers: { Accept: 'application/json' } },
      timeoutMs,
      signal,
    )
    if (response.status !== 200) {
      throw createYoutubeApiError(response.status)
    }
    const items = response.data.items || []
    for (const item of items) {
      const videoId = item.contentDetails?.videoId || item.snippet?.resourceId?.videoId || ''
      if (!videoId || !VIDEO_ID_RE.test(videoId)) continue
      collected.push({
        videoId,
        title: item.snippet?.title || videoId,
        publishedAt: item.contentDetails?.videoPublishedAt || '',
        description: (item.snippet?.description || '').replace(/\s+/g, ' ').trim(),
      })
    }
    if (!response.data.nextPageToken) break
    pageToken = response.data.nextPageToken
  }
  return collected
}

const buildListingResult = (
  targetUrl: string,
  title: string,
  subtitleLines: string[],
  items: Array<{ videoId: string; title: string; publishedAt: string; description: string }>,
  maxContentLength: number,
): UrlReadResult => {
  const lines: string[] = []
  lines.push(`# ${title}`)
  lines.push('')
  lines.push(`- 来源: YouTube（${targetUrl}）`)
  for (const sub of subtitleLines) {
    if (sub) lines.push(`- ${sub}`)
  }
  lines.push(`- 抓取条目数: ${items.length}（按列表顺序）`)
  lines.push('')
  if (items.length === 0) {
    lines.push('当前列表未返回任何公开视频条目。')
  } else {
    lines.push('## 视频列表')
    items.forEach((item, index) => {
      lines.push(`${index + 1}. ${item.title}`)
      lines.push(`   - 链接: https://www.youtube.com/watch?v=${item.videoId}`)
      if (item.publishedAt) lines.push(`   - 发布时间: ${item.publishedAt}`)
      if (item.description) lines.push(`   - 简介: ${item.description.slice(0, 220)}`)
    })
  }
  const textContent = normalizeText(lines.join('\n'), maxContentLength)
  return {
    title,
    url: targetUrl,
    finalUrl: targetUrl,
    content: '',
    textContent,
    resourceType: 'page',
    contentType: 'application/json',
    excerpt: textContent.slice(0, 220),
    wordCount: textContent.split(/\s+/).filter(Boolean).length,
    siteName: 'YouTube',
    engine: 'youtube_api',
    fallbackUsed: 'youtube_api',
    contentFormat: 'markdown',
    contentKind: 'structured',
    confidence: 0.92,
  }
}

interface VideoMetadata {
  title: string
  channelTitle: string
  publishedAt: string
  duration: string
  description: string
  viewCount?: string
  likeCount?: string
  leadImageUrl?: string
}

const fetchVideoMetadata = async (
  videoId: string,
  apiKey: string | undefined,
  provider: YoutubeProvider,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<VideoMetadata> => {
  if (apiKey) {
    const params = new URLSearchParams({
      part: 'snippet,contentDetails,statistics',
      id: videoId,
      key: apiKey,
    })
    const response = await fetchJsonWithTimeout<VideoApiResponse>(
      provider,
      `${YOUTUBE_API_BASE}/videos?${params.toString()}`,
      { method: 'GET', headers: { Accept: 'application/json' } },
      timeoutMs,
      signal,
    )
    if (response.status !== 200) {
      throw createYoutubeApiError(response.status)
    }
    const item = response.data.items?.[0]
    if (!item) {
      throw new YoutubeApiError('未找到对应的 YouTube 视频', 404, 'VIDEO_NOT_FOUND')
    }
    return {
      title: item.snippet?.title || videoId,
      channelTitle: item.snippet?.channelTitle || '',
      publishedAt: item.snippet?.publishedAt || '',
      duration: formatIsoDuration(item.contentDetails?.duration),
      description: item.snippet?.description || '',
      ...(item.statistics?.viewCount ? { viewCount: item.statistics.viewCount } : {}),
      ...(item.statistics?.likeCount ? { likeCount: item.statistics.likeCount } : {}),
      ...(pickThumbnail(item.snippet?.thumbnails) ? { leadImageUrl: pickThumbnail(item.snippet?.thumbnails) } : {}),
    }
  }

  // 仅配置 Supadata 时，用轻量 oEmbed 获取基础元数据
  const oembedUrl = `https://www.youtube.com/oembed?url=${encodeURIComponent(`https://www.youtube.com/watch?v=${videoId}`)}&format=json`
  const response = await fetchJsonWithTimeout<OEmbedResponse>(
    provider,
    oembedUrl,
    { method: 'GET', headers: { Accept: 'application/json' } },
    timeoutMs,
    signal,
  )
  if (response.status !== 200) {
    throw new YoutubeApiError(`YouTube oEmbed 失败：HTTP ${response.status}`, response.status, 'OEMBED_ERROR')
  }
  return {
    title: response.data.title || videoId,
    channelTitle: response.data.author_name || '',
    publishedAt: '',
    duration: '',
    description: '',
    ...(response.data.thumbnail_url ? { leadImageUrl: response.data.thumbnail_url } : {}),
  }
}

interface TranscriptFetchOutcome {
  transcript: string
  lang?: string
  unavailableReason?: string
  transientError?: string
}

const fetchTranscript = async (
  videoId: string,
  apiKey: string,
  allowAuto: boolean,
  provider: YoutubeProvider,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<TranscriptFetchOutcome> => {
  const mode = allowAuto ? 'auto' : 'native'
  const requestedUrl = `https://www.youtube.com/watch?v=${videoId}`
  const requestUrl = `${SUPADATA_API_BASE}/transcript?url=${encodeURIComponent(requestedUrl)}&mode=${mode}`
  const headers = { Accept: 'application/json', 'x-api-key': apiKey }

  const initial = await fetchJsonWithTimeout<SupadataTranscriptPayload>(
    provider,
    requestUrl,
    { method: 'GET', headers },
    timeoutMs,
    signal,
  ).catch((error) => {
    if (error && typeof error === 'object' && 'name' in error && (error as { name?: string }).name === 'AbortError') {
      throw error
    }
    return { status: 0, data: { content: '' } as SupadataTranscriptPayload }
  })

  if (initial.status === 0) {
    return { transcript: '', transientError: 'Supadata 网络请求失败' }
  }
  if (initial.status === 206 || initial.status === 204 || initial.status === 404) {
    return {
      transcript: '',
      unavailableReason: allowAuto
        ? '该视频暂无可用字幕（mode=auto 未返回可用字幕）'
        : '该视频没有可用的原生字幕（当前使用 mode=native，未触发付费 AI 语音转写）',
    }
  }
  if (initial.status === 429 || initial.status >= 500) {
    return { transcript: '', transientError: `Supadata 临时不可用（HTTP ${initial.status}）` }
  }
  if (initial.status === 202 && initial.data?.jobId) {
    const jobId = initial.data.jobId
    const deadline = Date.now() + Math.max(1_000, timeoutMs)
    let lastStatus = 202
    while (Date.now() < deadline) {
      if (signal?.aborted) {
        throw signal.reason ?? new DOMException('Request was cancelled', 'AbortError')
      }
      await waitWithSignal(SUPADATA_POLL_INTERVAL_MS, signal)
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      const polled = await fetchJsonWithTimeout<SupadataTranscriptPayload>(
        provider,
        `${SUPADATA_API_BASE}/transcript/${encodeURIComponent(jobId)}`,
        { method: 'GET', headers },
        remaining,
        signal,
      )
      lastStatus = polled.status
      if (polled.status === 200) {
        if (polled.data.status === 'failed') {
          return { transcript: '', transientError: 'Supadata 字幕任务失败' }
        }
        if (polled.data.status === 'active' || polled.data.status === 'queued') continue
        const text = formatTranscriptContent(polled.data)
        if (text) {
          return {
            transcript: text,
            ...(polled.data.lang ? { lang: polled.data.lang } : {}),
          }
        }
        if (polled.data.status === 'completed') {
          return { transcript: '', unavailableReason: '该视频暂无可用字幕' }
        }
      }
      if (polled.status === 206 || polled.status === 204 || polled.status === 404) {
        return {
          transcript: '',
          unavailableReason: '该视频暂无可用字幕',
        }
      }
      if (polled.status === 429 || polled.status >= 500) {
        return { transcript: '', transientError: `Supadata 轮询临时失败（HTTP ${polled.status}）` }
      }
    }
    return { transcript: '', transientError: `Supadata 异步转写超时（最后状态 HTTP ${lastStatus}）` }
  }
  if (initial.status !== 200) {
    return { transcript: '', transientError: `Supadata 返回异常状态（HTTP ${initial.status}）` }
  }

  const text = formatTranscriptContent(initial.data)
  if (!text) {
    return {
      transcript: '',
      unavailableReason: allowAuto
        ? '该视频暂无可用字幕（mode=auto 未返回可用字幕）'
        : '该视频没有可用的原生字幕（当前使用 mode=native，未触发付费 AI 语音转写）',
    }
  }
  return {
    transcript: text,
    ...(initial.data.lang ? { lang: initial.data.lang } : {}),
  }
}

const buildVideoResult = (
  videoId: string,
  url: string,
  metadata: VideoMetadata,
  transcriptOutcome: TranscriptFetchOutcome,
  maxContentLength: number,
): UrlReadResult => {
  const parts: string[] = []
  parts.push(`# ${metadata.title}`)
  parts.push('')
  parts.push(`- 视频链接: ${url}`)
  parts.push(`- 视频 ID: ${videoId}`)
  if (metadata.channelTitle) parts.push(`- 频道: ${metadata.channelTitle}`)
  if (metadata.publishedAt) parts.push(`- 发布时间: ${metadata.publishedAt}`)
  if (metadata.duration) parts.push(`- 时长: ${metadata.duration}`)
  if (metadata.viewCount) parts.push(`- 播放量: ${metadata.viewCount}`)
  if (metadata.likeCount) parts.push(`- 点赞数: ${metadata.likeCount}`)
  if (metadata.description.trim()) {
    parts.push('')
    parts.push('## 视频简介与章节')
    parts.push(metadata.description.trim())
  }
  parts.push('')
  parts.push('## 视频字幕 / 口播文稿')
  if (transcriptOutcome.transcript) {
    if (transcriptOutcome.lang) {
      parts.push(`- 字幕语言: ${transcriptOutcome.lang}`)
      parts.push('')
    }
    parts.push(transcriptOutcome.transcript)
  } else {
    const note = transcriptOutcome.unavailableReason || transcriptOutcome.transientError || '当前未获取到字幕'
    parts.push(`- 字幕状态: ${note}`)
  }

  const textContent = normalizeText(parts.join('\n'), maxContentLength)
  return {
    title: metadata.title,
    url,
    finalUrl: url,
    content: '',
    textContent,
    resourceType: 'page',
    contentType: 'application/json',
    excerpt: metadata.description.trim().slice(0, 220) || textContent.slice(0, 220),
    byline: metadata.channelTitle || undefined,
    siteName: 'YouTube',
    ...(metadata.publishedAt ? { publishedTime: metadata.publishedAt } : {}),
    ...(metadata.leadImageUrl ? { leadImageUrl: metadata.leadImageUrl } : {}),
    ...(transcriptOutcome.lang ? { lang: transcriptOutcome.lang } : {}),
    wordCount: textContent.split(/\s+/).filter(Boolean).length,
    engine: 'youtube_api',
    fallbackUsed: 'youtube_api',
    contentFormat: 'markdown',
    contentKind: 'article',
    confidence: 0.92,
  }
}

export async function readYoutubeUrl(
  rawUrl: string,
  options: YoutubeReadOptions,
): Promise<YoutubeReadOutcome> {
  const target = parseYoutubeTarget(rawUrl)
  if (!target) return { status: 'skipped', reason: '非 YouTube 专用通道目标' }

  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES
  const provider = { fetchImpl: options.fetchImpl ?? fetch, maxBodyBytes }
  const youtubeApiKey = (options.youtubeApiKey || '').trim()
  const supadataApiKey = (options.supadataApiKey || '').trim()
  const allowAuto = Boolean(options.supadataAllowAuto)
  const maxContentLength = Math.max(200, options.maxContentLength || 100000)
  const timeoutMs = Math.max(1000, options.timeoutMs || 15_000)
  const freshness = options.freshness ?? 'default'
  const cache = new YoutubeDiskCache<UrlReadResult>({ cacheDir: options.cacheDir, now: options.now })

  const startedAt = options.now ? options.now() : Date.now()

  if (target.kind === 'channel' || target.kind === 'playlist') {
    if (!youtubeApiKey) {
      return { status: 'skipped', reason: '未配置 YouTube Data API Key，跳过频道/列表专用通道' }
    }
    const cacheKey = `listing:${target.normalizedUrl}:${maxContentLength}:${maxBodyBytes}`
    if (freshness !== 'current' && cache.enabled) {
      const cached = await cache.get(cacheKey)
      if (cached) return { status: 'success', result: cached, cacheHit: true }
    }
    const remainingMs = Math.max(1_000, timeoutMs - ((options.now ? options.now() : Date.now()) - startedAt))
    try {
      let title = 'YouTube 频道视频列表'
      const subtitleLines: string[] = []
      let playlistId = ''
      if (target.kind === 'channel') {
        const channel = await fetchChannelPlaylistId(target, youtubeApiKey, provider, remainingMs, options.signal)
        title = channel.channelTitle
        playlistId = channel.uploadsPlaylistId
        subtitleLines.push(`频道 ID: ${channel.channelId}`)
      } else {
        const infoParams = new URLSearchParams({ part: 'snippet', id: target.playlistId, key: youtubeApiKey })
        const info = await fetchJsonWithTimeout<PlaylistApiResponse>(
          provider,
          `${YOUTUBE_API_BASE}/playlists?${infoParams.toString()}`,
          { method: 'GET', headers: { Accept: 'application/json' } },
          remainingMs,
          options.signal,
        )
        if (info.status !== 200) throw createYoutubeApiError(info.status)
        title = info.data.items?.[0]?.snippet?.title || `YouTube 播放列表 ${target.playlistId}`
        playlistId = target.playlistId
        subtitleLines.push(`播放列表 ID: ${target.playlistId}`)
      }
      const items = await fetchPlaylistItems(playlistId, youtubeApiKey, provider, remainingMs, options.signal)
      const result = buildListingResult(target.normalizedUrl, title, subtitleLines, items, maxContentLength)
      if (freshness !== 'current' && cache.enabled) {
        await cache.set(cacheKey, result, YOUTUBE_LISTING_CACHE_TTL_MS)
      }
      return { status: 'success', result }
    } catch (error) {
      if (options.signal?.aborted) {
        return { status: 'error', errorCode: 'CANCELLED', reason: 'Request was cancelled' }
      }
      const name = error && typeof error === 'object' && 'name' in error ? (error as { name?: string }).name : undefined
      if (name === 'AbortError') {
        return { status: 'error', errorCode: 'TIMEOUT', reason: 'YouTube 专用通道请求超时' }
      }
      const message = error instanceof Error ? error.message : 'YouTube 专用通道失败'
      return { status: 'error', errorCode: 'FETCH_FAILED', reason: message }
    }
  }

  // 单视频 / 直播回放
  if (!youtubeApiKey && !supadataApiKey) {
    return { status: 'skipped', reason: '未配置 YouTube Data API Key 或 Supadata API Key，跳过单视频专用通道' }
  }
  const cacheKey = `video:${target.videoId}:${youtubeApiKey ? 'meta' : 'oembed'}:${supadataApiKey ? (allowAuto ? 'auto' : 'native') : 'no-sub'}:${maxContentLength}:${maxBodyBytes}`
  if (freshness !== 'current' && cache.enabled) {
    const cached = await cache.get(cacheKey)
    if (cached) return { status: 'success', result: cached, cacheHit: true }
  }

  try {
    const remainingMs = Math.max(1_000, timeoutMs - ((options.now ? options.now() : Date.now()) - startedAt))
    let metadata: VideoMetadata
    let metadataFailed = false
    let metadataFailureMessage = ''
    try {
      metadata = await fetchVideoMetadata(target.videoId, youtubeApiKey || undefined, provider, remainingMs, options.signal)
    } catch (error) {
      if (options.signal?.aborted) throw error
      const name = error && typeof error === 'object' && 'name' in error ? (error as { name?: string }).name : undefined
      if (name === 'AbortError' || !supadataApiKey) throw error
      metadataFailed = true
      metadataFailureMessage = error instanceof Error ? error.message : '元数据获取失败'
      metadata = {
        title: target.videoId,
        channelTitle: '',
        publishedAt: '',
        duration: '',
        description: '',
      }
    }

    let transcriptOutcome: TranscriptFetchOutcome = { transcript: '' }
    if (supadataApiKey) {
      const transcriptBudget = Math.max(1_000, timeoutMs - ((options.now ? options.now() : Date.now()) - startedAt))
      transcriptOutcome = await fetchTranscript(
        target.videoId,
        supadataApiKey,
        allowAuto,
        provider,
        transcriptBudget,
        options.signal,
      )
    }

    if (metadataFailed && !transcriptOutcome.transcript) {
      return {
        status: 'error',
        errorCode: 'FETCH_FAILED',
        reason: metadataFailureMessage || transcriptOutcome.transientError || 'YouTube 元数据与字幕均不可用',
      }
    }

    const result = buildVideoResult(target.videoId, target.normalizedUrl, metadata, transcriptOutcome, maxContentLength)
    if (freshness !== 'current' && cache.enabled) {
      // 网络/限流临时错误或元数据降级不写长缓存；确定性无字幕按 6 小时短缓存；有字或仅元数据按 7 天缓存
      if (!transcriptOutcome.transientError && !metadataFailed) {
        const ttl = transcriptOutcome.unavailableReason && !transcriptOutcome.transcript
          ? YOUTUBE_VIDEO_NO_TRANSCRIPT_TTL_MS
          : YOUTUBE_VIDEO_CACHE_TTL_MS
        await cache.set(cacheKey, result, ttl)
      }
    }
    return { status: 'success', result }
  } catch (error) {
    if (options.signal?.aborted) {
      return { status: 'error', errorCode: 'CANCELLED', reason: 'Request was cancelled' }
    }
    const name = error && typeof error === 'object' && 'name' in error ? (error as { name?: string }).name : undefined
    if (name === 'AbortError') {
      return { status: 'error', errorCode: 'TIMEOUT', reason: 'YouTube 专用通道请求超时' }
    }
    const message = error instanceof Error ? error.message : 'YouTube 专用通道失败'
    return { status: 'error', errorCode: 'FETCH_FAILED', reason: message }
  }
}
