import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fetchWithWebAuthRefresh,
  isTransientAuthRefreshError,
  resetWebRefreshStateForTests,
} from '@/lib/http/auth-refresh'
import { resetUnauthorizedRedirectStateForTests } from '@/lib/api'
import { streamChat } from '@/features/chat/api/streaming'
import { streamBattle } from '@/api/battle'
import { uploadWorkspaceFileRequest } from '@/api/workspace-files'

const encoder = new TextEncoder()

const createSseResponse = (lines: string[]) => {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const line of lines) {
        controller.enqueue(encoder.encode(line))
      }
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  })
}

describe('Raw fetch single-flight 401 refresh parity', () => {
  beforeEach(() => {
    resetWebRefreshStateForTests()
    resetUnauthorizedRedirectStateForTests()
    window.localStorage.setItem('auth-storage', JSON.stringify({ state: { user: { id: 1 } } }))
  })

  afterEach(() => {
    resetWebRefreshStateForTests()
    resetUnauthorizedRedirectStateForTests()
    window.localStorage.clear()
    vi.restoreAllMocks()
  })

  it('refreshes once and replays on fetchWithWebAuthRefresh 401', async () => {
    const onUnauthorized = vi.fn()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    let attempts = 0
    const response = await fetchWithWebAuthRefresh(
      async () => {
        attempts += 1
        return new Response(attempts === 1 ? 'expired' : 'ok', {
          status: attempts === 1 ? 401 : 200,
        })
      },
      { baseURL: '/api', onUnauthorized },
    )

    expect(response.status).toBe(200)
    expect(attempts).toBe(2)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('does not invoke onUnauthorized when refresh fails with transient 503', async () => {
    const onUnauthorized = vi.fn()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Service Unavailable', { status: 503 }),
    )

    let caught: unknown
    try {
      await fetchWithWebAuthRefresh(
        async () => new Response('expired', { status: 401 }),
        { baseURL: '/api', onUnauthorized },
      )
    } catch (error) {
      caught = error
    }

    expect(isTransientAuthRefreshError(caught)).toBe(true)
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('invokes onUnauthorized when refresh fails with 401', async () => {
    const onUnauthorized = vi.fn()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: false, code: 'AUTH_REFRESH_EXPIRED' }), {
        status: 401,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    await expect(
      fetchWithWebAuthRefresh(
        async () => new Response('expired', { status: 401 }),
        { baseURL: '/api', onUnauthorized },
      ),
    ).rejects.toThrow('Unauthorized')
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('refreshes and replays streamChat SSE on initial 401', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    fetchSpy
      .mockResolvedValueOnce(new Response('expired', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        createSseResponse([
          'data: {"type":"content","content":"recovered"}\n\n',
          'data: {"type":"complete"}\n\n',
        ]),
      )

    const chunks = []
    for await (const chunk of streamChat(42, 'hello')) {
      chunks.push(chunk)
    }

    expect(chunks.some((c) => c.type === 'content' && c.content === 'recovered')).toBe(true)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(fetchSpy.mock.calls[1][0]).toBe('/api/auth/refresh')
    expect(window.localStorage.getItem('auth-storage')).not.toBeNull()
  })

  it('refreshes and replays streamBattle SSE on initial 401', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    fetchSpy
      .mockResolvedValueOnce(new Response('expired', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        createSseResponse([
          'data: {"type":"complete","runId":7}\n\n',
          'data: [DONE]\n\n',
        ]),
      )

    const events = []
    for await (const evt of streamBattle({
      mode: 'multi_model',
      prompt: { text: 'q' },
      expectedAnswer: { text: 'a' },
      judge: { modelId: 'm1' },
      runsPerModel: 1,
      passK: 1,
      models: [{ modelId: 'm1' }],
    })) {
      events.push(evt)
    }

    expect(events).toEqual([{ type: 'complete', runId: 7 }])
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(fetchSpy.mock.calls[1][0]).toBe('/api/auth/refresh')
  })

  it('refreshes and replays workspace file upload on 401', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    fetchSpy
      .mockResolvedValueOnce(new Response('expired', { status: 401 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true, data: { workspacePath: 'input/a.txt' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )

    const file = new File(['hello'], 'a.txt', { type: 'text/plain' })
    const res = await uploadWorkspaceFileRequest(9, file)
    expect(res.status).toBe(200)
    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(fetchSpy.mock.calls[0][0]).toBe('/api/chat/sessions/9/files')
    expect(fetchSpy.mock.calls[1][0]).toBe('/api/auth/refresh')
    expect(fetchSpy.mock.calls[2][0]).toBe('/api/chat/sessions/9/files')
  })
})
