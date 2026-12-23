import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  formatIsoDuration,
  formatTimestamp,
  formatTranscriptContent,
  parseYoutubeTarget,
  readYoutubeUrl,
} from '../youtube'

describe('youtube target parsing', () => {
  test('matches watch, live, shorts, embed and youtu.be video URLs', () => {
    expect(parseYoutubeTarget('https://www.youtube.com/watch?v=D9AwP98dr2Y&t=10s#1')).toEqual({
      kind: 'video',
      videoId: 'D9AwP98dr2Y',
      normalizedUrl: 'https://www.youtube.com/watch?v=D9AwP98dr2Y',
    })
    expect(parseYoutubeTarget('https://www.youtube.com/live/nUYpSd6eVEM')).toEqual({
      kind: 'video',
      videoId: 'nUYpSd6eVEM',
      normalizedUrl: 'https://www.youtube.com/watch?v=nUYpSd6eVEM',
    })
    expect(parseYoutubeTarget('https://youtu.be/Alx8jyN-S80')).toEqual({
      kind: 'video',
      videoId: 'Alx8jyN-S80',
      normalizedUrl: 'https://www.youtube.com/watch?v=Alx8jyN-S80',
    })
    expect(parseYoutubeTarget('https://m.youtube.com/shorts/AbCdEf12345')).toEqual({
      kind: 'video',
      videoId: 'AbCdEf12345',
      normalizedUrl: 'https://www.youtube.com/watch?v=AbCdEf12345',
    })
  })

  test('matches channel IDs, encoded Chinese @handles, playlists and legacy usernames', () => {
    expect(
      parseYoutubeTarget('https://www.youtube.com/channel/UCJAPsTtcJJWGk8e-_CJL8TQ/videos'),
    ).toEqual({
      kind: 'channel',
      channelId: 'UCJAPsTtcJJWGk8e-_CJL8TQ',
      normalizedUrl: 'https://www.youtube.com/channel/UCJAPsTtcJJWGk8e-_CJL8TQ',
    })
    expect(
      parseYoutubeTarget('https://www.youtube.com/@%E4%B8%80%E4%B8%AA%E7%8B%A0%E4%BA%BA/videos'),
    ).toEqual({
      kind: 'channel',
      handle: '一个狠人',
      normalizedUrl: `https://www.youtube.com/@${encodeURIComponent('一个狠人')}`,
    })
    expect(
      parseYoutubeTarget('https://www.youtube.com/playlist?list=UUJAPsTtcJJWGk8e-_CJL8TQ'),
    ).toEqual({
      kind: 'playlist',
      playlistId: 'UUJAPsTtcJJWGk8e-_CJL8TQ',
      normalizedUrl: 'https://www.youtube.com/playlist?list=UUJAPsTtcJJWGk8e-_CJL8TQ',
    })
    expect(parseYoutubeTarget('https://www.youtube.com/user/exampleUser')).toEqual({
      kind: 'channel',
      username: 'exampleUser',
      normalizedUrl: 'https://www.youtube.com/user/exampleUser',
    })
  })

  test('never intercepts RSS feeds, search pages or non-YouTube hosts', () => {
    expect(
      parseYoutubeTarget('https://www.youtube.com/feeds/videos.xml?channel_id=UCJAPsTtcJJWGk8e-_CJL8TQ'),
    ).toBeNull()
    expect(parseYoutubeTarget('https://www.youtube.com/results?search_query=test')).toBeNull()
    expect(parseYoutubeTarget('https://example.com/watch?v=D9AwP98dr2Y')).toBeNull()
  })
})

describe('youtube formatting helpers', () => {
  test('formats ISO durations and millisecond timestamps', () => {
    expect(formatIsoDuration('PT1H23M45S')).toBe('01:23:45')
    expect(formatIsoDuration('PT5M10S')).toBe('05:10')
    expect(formatTimestamp(0)).toBe('00:00')
    expect(formatTimestamp(3_723_000)).toBe('01:02:03')
  })

  test('groups transcript segments into timestamped paragraphs', () => {
    const formatted = formatTranscriptContent({
      content: [
        { text: 'Hello everyone.', offset: 0, duration: 2000 },
        { text: 'Welcome to the stream.', offset: 3000, duration: 2000 },
        { text: 'Later topic.', offset: 60_000, duration: 2000 },
      ],
    })
    expect(formatted).toContain('[00:00] Hello everyone. Welcome to the stream.')
    expect(formatted).toContain('[01:00] Later topic.')
  })
})

describe('readYoutubeUrl', () => {
  const makeResponse = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { 'content-type': 'application/json' },
    })

  test('paginates channel uploads beyond 15 items via Data API v3', async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/channels?')) {
        return makeResponse({
          items: [
            {
              id: 'UCJAPsTtcJJWGk8e-_CJL8TQ',
              snippet: { title: '一个狠人' },
              contentDetails: { relatedPlaylists: { uploads: 'UUJAPsTtcJJWGk8e-_CJL8TQ' } },
            },
          ],
        })
      }
      if (url.includes('/playlistItems?') && !url.includes('pageToken=')) {
        return makeResponse({
          items: Array.from({ length: 20 }, (_, i) => ({
            contentDetails: { videoId: `vid${String(i).padStart(8, '0')}` },
            snippet: {
              title: `Video ${i + 1}`,
              publishedAt: '2026-11-12T00:00:00Z',
              description: 'desc',
            },
          })),
          nextPageToken: 'page-2',
        })
      }
      if (url.includes('/playlistItems?') && url.includes('pageToken=page-2')) {
        return makeResponse({
          items: [
            {
              contentDetails: { videoId: 'vidOld00001', videoPublishedAt: '2026-11-01T00:00:00Z' },
              snippet: {
                title: 'Older November Video',
                publishedAt: '2026-11-13T00:00:00Z',
                description: 'old desc',
              },
            },
          ],
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const outcome = await readYoutubeUrl('https://www.youtube.com/channel/UCJAPsTtcJJWGk8e-_CJL8TQ/videos', {
      youtubeApiKey: 'yt-key',
      maxContentLength: 100000,
      timeoutMs: 10000,
      fetchImpl: fetchMock as typeof fetch,
    })

    expect(outcome.status).toBe('success')
    expect(outcome.result?.engine).toBe('youtube_api')
    expect(outcome.result?.contentKind).toBe('structured')
    expect(outcome.result?.title).toBe('一个狠人')
    expect(outcome.result?.textContent).toContain('抓取条目数: 21')
    expect(outcome.result?.textContent).toContain('Older November Video')
    expect(outcome.result?.textContent).toContain('发布时间: 2026-11-01T00:00:00Z')
    expect(outcome.result?.textContent).not.toContain('2026-11-13T00:00:00Z')
  })

  test('fetches video metadata + native transcript (mode=native) and reuses disk cache', async () => {
    const cacheDir = await fs.mkdtemp(path.join(os.tmpdir(), 'yt-cache-test-'))
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/videos?')) {
        return makeResponse({
          items: [
            {
              id: 'D9AwP98dr2Y',
              snippet: {
                title: '黄仁勋深度分析',
                channelTitle: '一个狠人',
                publishedAt: '2026-11-12T00:00:00Z',
                description: '00:00 开场\n05:00 主题',
                thumbnails: { high: { url: 'https://i.ytimg.com/vi/D9AwP98dr2Y/hq.jpg' } },
              },
              contentDetails: { duration: 'PT1H15M30S' },
              statistics: { viewCount: '12345' },
            },
          ],
        })
      }
      if (url.includes('api.supadata.ai/v1/transcript')) {
        expect(url).toContain('mode=native')
        return makeResponse({
          lang: 'zh',
          content: [{ text: '大家好，今天我们聊聊英伟达。', offset: 0, duration: 5000 }],
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const opts = {
      youtubeApiKey: 'yt-key',
      supadataApiKey: 'supa-key',
      supadataAllowAuto: false,
      maxContentLength: 100000,
      timeoutMs: 10000,
      cacheDir,
      fetchImpl: fetchMock as typeof fetch,
    }
    const first = await readYoutubeUrl('https://www.youtube.com/watch?v=D9AwP98dr2Y', opts)
    expect(first.status).toBe('success')
    expect(first.result?.textContent).toContain('01:15:30')
    expect(first.result?.textContent).toContain('[00:00] 大家好，今天我们聊聊英伟达。')
    expect(first.cacheHit).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(2)

    const second = await readYoutubeUrl('https://www.youtube.com/watch?v=D9AwP98dr2Y', opts)
    expect(second.status).toBe('success')
    expect(second.cacheHit).toBe(true)
    expect(fetchMock).toHaveBeenCalledTimes(2)

    // freshness=current 绕过本地缓存
    const fresh = await readYoutubeUrl('https://www.youtube.com/watch?v=D9AwP98dr2Y', {
      ...opts,
      freshness: 'current',
    })
    expect(fresh.cacheHit).toBeUndefined()
    expect(fetchMock).toHaveBeenCalledTimes(4)

    // The cached result includes truncation; another limit must not reuse it.
    const shorter = await readYoutubeUrl('https://www.youtube.com/watch?v=D9AwP98dr2Y', {
      ...opts, maxContentLength: 200,
    })
    expect(shorter.result?.textContent).toContain('内容已截断')
    expect(shorter.result?.textContent).not.toBe(first.result?.textContent)

    await fs.rm(cacheDir, { recursive: true, force: true })
  })

  test('degrades gracefully on 206 transcript-unavailable and uses mode=auto only when allowed', async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('/videos?')) {
        return makeResponse({
          items: [
            {
              id: 'nUYpSd6eVEM',
              snippet: { title: 'Live Replay', channelTitle: 'Creator', description: 'desc' },
              contentDetails: { duration: 'PT2H00M00S' },
            },
          ],
        })
      }
      if (url.includes('api.supadata.ai/v1/transcript')) {
        expect(url).toContain('mode=auto')
        return makeResponse({ error: 'transcript-unavailable' }, 206)
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const outcome = await readYoutubeUrl('https://www.youtube.com/live/nUYpSd6eVEM', {
      youtubeApiKey: 'yt-key',
      supadataApiKey: 'supa-key',
      supadataAllowAuto: true,
      maxContentLength: 100000,
      timeoutMs: 10000,
      fetchImpl: fetchMock as typeof fetch,
    })

    expect(outcome.status).toBe('success')
    expect(outcome.result?.textContent).toContain('Live Replay')
    expect(outcome.result?.textContent).toContain('字幕状态')
  })

  test('skips when required API keys are absent', async () => {
    const channelOutcome = await readYoutubeUrl('https://www.youtube.com/channel/UCJAPsTtcJJWGk8e-_CJL8TQ', {
      maxContentLength: 100000,
      timeoutMs: 5000,
    })
    expect(channelOutcome.status).toBe('skipped')

    const videoOutcome = await readYoutubeUrl('https://www.youtube.com/watch?v=D9AwP98dr2Y', {
      maxContentLength: 100000,
      timeoutMs: 5000,
    })
    expect(videoOutcome.status).toBe('skipped')
  })

  test('supadata-only mode still succeeds when oEmbed metadata returns 429', async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url.includes('youtube.com/oembed')) {
        return new Response('Too Many Requests', { status: 429 })
      }
      if (url.includes('api.supadata.ai/v1/transcript')) {
        expect(url).toContain('mode=native')
        return makeResponse({
          lang: 'zh',
          content: [{ text: '元数据降级但字幕可用。', offset: 0, duration: 3000 }],
        })
      }
      throw new Error(`unexpected fetch: ${url}`)
    })

    const outcome = await readYoutubeUrl('https://www.youtube.com/watch?v=D9AwP98dr2Y', {
      supadataApiKey: 'supa-key',
      maxContentLength: 100000,
      timeoutMs: 10000,
      fetchImpl: fetchMock as typeof fetch,
    })

    expect(outcome.status).toBe('success')
    expect(outcome.result?.textContent).toContain('元数据降级但字幕可用。')
  })

  test('polls Supadata 202 async job until transcript completes', async () => {
    jest.useFakeTimers()
    try {
      let pollCount = 0
      const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('youtube.com/oembed')) {
          return makeResponse({ title: 'Async Video', author_name: 'Author' })
        }
        if (url.includes('/v1/transcript?')) {
          expect(url).toContain('mode=auto')
          return makeResponse({ jobId: 'job-123' }, 202)
        }
        if (url.includes('/v1/transcript/job-123')) {
          pollCount += 1
          if (pollCount === 1) {
            return makeResponse({ status: 'active' })
          }
          return makeResponse({
            status: 'completed',
            lang: 'en',
            content: [{ text: 'Async transcript finished.', offset: 0, duration: 2000 }],
          })
        }
        throw new Error(`unexpected fetch: ${url}`)
      })

      const pending = readYoutubeUrl('https://www.youtube.com/watch?v=D9AwP98dr2Y', {
        supadataApiKey: 'supa-key',
        supadataAllowAuto: true,
        maxContentLength: 100000,
        timeoutMs: 10000,
        fetchImpl: fetchMock as typeof fetch,
      })
      await jest.advanceTimersByTimeAsync(4_500)
      const outcome = await pending

      expect(outcome.status).toBe('success')
      expect(pollCount).toBe(2)
      expect(outcome.result?.textContent).toContain('Async transcript finished.')
    } finally {
      jest.useRealTimers()
    }
  })

  test('stops polling a failed Supadata job and keeps video metadata', async () => {
    jest.useFakeTimers()
    try {
      const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
        const url = String(input)
        if (url.includes('/oembed')) return makeResponse({ title: 'Video title' })
        if (url.includes('/transcript?')) return makeResponse({ jobId: 'job-123' }, 202)
        return makeResponse({ status: 'failed', error: { message: 'upstream diagnostic' } })
      })
      const pending = readYoutubeUrl('https://www.youtube.com/watch?v=D9AwP98dr2Y', {
        supadataApiKey: 'supa-key', supadataAllowAuto: true,
        maxContentLength: 10000, timeoutMs: 10000, fetchImpl: fetchMock,
      })
      await jest.advanceTimersByTimeAsync(10000)
      const outcome = await pending
      expect(fetchMock).toHaveBeenCalledTimes(3)
      expect(outcome.result?.title).toBe('Video title')
      expect(outcome.result?.textContent).toContain('Supadata 字幕任务失败')
      expect(outcome.result?.textContent).not.toContain('upstream diagnostic')
    } finally {
      jest.useRealTimers()
    }
  })

  test('does not expose YouTube API error diagnostics', async () => {
    const outcome = await readYoutubeUrl('https://www.youtube.com/@example', {
      youtubeApiKey: 'yt-key', maxContentLength: 10000, timeoutMs: 10000,
      fetchImpl: jest.fn(async () => makeResponse({ error: { message: 'upstream diagnostic' } }, 403)),
    })
    expect(outcome).toMatchObject({ status: 'error', reason: 'YouTube API 失败：HTTP 403' })
  })

  test('bounds YouTube API response bodies before parsing', async () => {
    const outcome = await readYoutubeUrl('https://www.youtube.com/@example', {
      youtubeApiKey: 'yt-key', maxContentLength: 10000, maxBodyBytes: 64, timeoutMs: 10000,
      fetchImpl: jest.fn(async () => makeResponse({ items: [], title: 'a'.repeat(65) })),
    })
    expect(outcome).toMatchObject({ status: 'error', reason: expect.stringContaining('Response body is too large') })
  })
})
