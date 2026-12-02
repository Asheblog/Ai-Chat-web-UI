import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  fetchWithWebAuthRefresh,
  isTransientAuthRefreshError,
  notifyAuthSessionChanged,
  refreshWebSession,
  resetWebRefreshStateForTests,
} from '@/lib/http/auth-refresh'
import { resetUnauthorizedRedirectStateForTests } from '@/lib/api'
import { streamChat } from '@/features/chat/api/streaming'
import { streamBattle } from '@/api/battle'
import { uploadWorkspaceFileRequest } from '@/api/workspace-files'

const encoder = new TextEncoder()

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const createGatedJsonResponse = (
  status: number,
  body: unknown,
  gate: Promise<void>,
  onRead?: () => void,
) =>
  ({
    status,
    ok: status >= 200 && status < 300,
    headers: { get: () => 'application/json' },
    clone: () => ({
      json: () => {
        onRead?.()
        return gate.then(() => body)
      },
    }),
  }) as unknown as Response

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

  it('passes business 401 responses through without refreshing or clearing the session', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const onUnauthorized = vi.fn()

    const response = await fetchWithWebAuthRefresh(
      async () =>
        new Response(
          JSON.stringify({ success: false, code: 'AUTH_PASSWORD_INCORRECT', error: '当前密码错误' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      { baseURL: '/api', onUnauthorized },
    )

    expect(response.status).toBe(401)
    await expect(response.json()).resolves.toEqual({
      success: false,
      code: 'AUTH_PASSWORD_INCORRECT',
      error: '当前密码错误',
    })
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(window.localStorage.getItem('auth-storage')).not.toBeNull()
  })

  it('clears the session on terminal 401 without attempting a refresh', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const onUnauthorized = vi.fn()

    await expect(
      fetchWithWebAuthRefresh(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              code: 'AUTH_SESSION_REVOKED',
              error: 'Session has been revoked',
            }),
            { status: 401, headers: { 'Content-Type': 'application/json' } },
          ),
        { baseURL: '/api', onUnauthorized },
      ),
    ).rejects.toMatchObject({ authRefreshOutcome: 'unauthorized', code: 'AUTH_SESSION_REVOKED' })

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('ignores a 401 from a request that started before the auth session changed', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const onUnauthorized = vi.fn()
    let release!: () => void
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })

    const pending = fetchWithWebAuthRefresh(
      async () => {
        await gate
        return new Response('expired', { status: 401 })
      },
      { baseURL: '/api', onUnauthorized },
    )

    await notifyAuthSessionChanged()
    release()

    const response = await pending
    expect(response.status).toBe(401)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('settles the in-flight refresh before the next auth request is sent', async () => {
    let release!: (value: Response) => void
    const gate = new Promise<Response>((resolve) => {
      release = resolve
    })
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(gate)
    const order: string[] = []

    const refresh = refreshWebSession('/api')
    const barrier = notifyAuthSessionChanged().then(() => {
      order.push('refresh-settled')
    })

    release(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    await refresh
    await barrier
    order.push('login-request')

    expect(order).toEqual(['refresh-settled', 'login-request'])
    expect(fetchSpy).toHaveBeenCalledTimes(1)
  })

  it('refreshes and replays for every refreshable access-token code', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const onUnauthorized = vi.fn()

    for (const code of ['AUTH_TOKEN_EXPIRED', 'AUTH_TOKEN_INVALID', 'AUTH_TOKEN_MISSING']) {
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ success: true }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      )

      let attempts = 0
      const response = await fetchWithWebAuthRefresh(
        async () => {
          attempts += 1
          return attempts === 1
            ? new Response(JSON.stringify({ success: false, code, error: 'expired' }), {
                status: 401,
                headers: { 'Content-Type': 'application/json' },
              })
            : new Response('ok', { status: 200 })
        },
        { baseURL: '/api', onUnauthorized },
      )

      expect(response.status).toBe(200)
      expect(attempts).toBe(2)
    }

    expect(fetchSpy).toHaveBeenCalledTimes(3)
    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(window.localStorage.getItem('auth-storage')).not.toBeNull()
  })

  it('treats refresh 423 AUTH_ACCOUNT_PENDING as a terminal session loss', async () => {
    const onUnauthorized = vi.fn()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          success: false,
          code: 'AUTH_ACCOUNT_PENDING',
          error: 'Account pending approval',
        }),
        { status: 423, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    await expect(
      fetchWithWebAuthRefresh(async () => new Response('expired', { status: 401 }), {
        baseURL: '/api',
        onUnauthorized,
      }),
    ).rejects.toMatchObject({ authRefreshOutcome: 'unauthorized' })

    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('keeps the session on gateway 403/423 without a structured auth code and on legacy refresh 404', async () => {
    const onUnauthorized = vi.fn()
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const execute = async () => new Response('expired', { status: 401 })

    fetchSpy.mockResolvedValueOnce(
      new Response('<html>Forbidden</html>', {
        status: 403,
        headers: { 'Content-Type': 'text/html' },
      }),
    )
    await expect(
      fetchWithWebAuthRefresh(execute, { baseURL: '/api', onUnauthorized }),
    ).rejects.toMatchObject({ authRefreshOutcome: 'transient_error' })

    fetchSpy.mockResolvedValueOnce(new Response('Locked', { status: 423 }))
    await expect(
      fetchWithWebAuthRefresh(execute, { baseURL: '/api', onUnauthorized }),
    ).rejects.toMatchObject({ authRefreshOutcome: 'transient_error' })

    expect(onUnauthorized).not.toHaveBeenCalled()
    expect(window.localStorage.getItem('auth-storage')).not.toBeNull()

    // 旧版后端没有 /auth/refresh：按无法续期处理，回落旧的登出行为
    fetchSpy.mockResolvedValueOnce(new Response('Not Found', { status: 404 }))
    await expect(
      fetchWithWebAuthRefresh(execute, { baseURL: '/api', onUnauthorized }),
    ).rejects.toMatchObject({ authRefreshOutcome: 'unauthorized' })

    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('does not refresh or clear the session for an unknown structured 401 code', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const onUnauthorized = vi.fn()

    const response = await fetchWithWebAuthRefresh(
      async () =>
        new Response(
          JSON.stringify({ success: false, code: 'AUTH_FUTURE_CODE', error: 'Unknown auth code' }),
          { status: 401, headers: { 'Content-Type': 'application/json' } },
        ),
      { baseURL: '/api', onUnauthorized },
    )

    expect(response.status).toBe(401)
    expect(fetchSpy).not.toHaveBeenCalled()
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('keeps the session when a replayed request still 401s without a structured code', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const onUnauthorized = vi.fn()
    let attempts = 0

    const response = await fetchWithWebAuthRefresh(
      async () => {
        attempts += 1
        return new Response('expired', { status: 401 })
      },
      { baseURL: '/api', onUnauthorized },
    )

    expect(attempts).toBe(2)
    expect(response.status).toBe(401)
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('keeps the session when a replayed request returns an unknown structured code', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const onUnauthorized = vi.fn()
    let attempts = 0

    const response = await fetchWithWebAuthRefresh(
      async () => {
        attempts += 1
        return attempts === 1
          ? new Response('expired', { status: 401 })
          : new Response(
              JSON.stringify({ success: false, code: 'AUTH_FUTURE_CODE', error: 'Unknown auth code' }),
              { status: 401, headers: { 'Content-Type': 'application/json' } },
            )
      },
      { baseURL: '/api', onUnauthorized },
    )

    expect(attempts).toBe(2)
    expect(response.status).toBe(401)
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('treats explicit access-token codes after a successful refresh as terminal', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const onUnauthorized = vi.fn()
    let attempts = 0

    await expect(
      fetchWithWebAuthRefresh(
        async () => {
          attempts += 1
          return attempts === 1
            ? new Response('expired', { status: 401 })
            : new Response(
                JSON.stringify({ success: false, code: 'AUTH_TOKEN_MISSING', error: 'Missing' }),
                { status: 401, headers: { 'Content-Type': 'application/json' } },
              )
        },
        { baseURL: '/api', onUnauthorized },
      ),
    ).rejects.toMatchObject({ authRefreshOutcome: 'unauthorized', code: 'AUTH_TOKEN_MISSING' })

    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('re-checks the auth session after reading a terminal 401 body before clearing', async () => {
    const gate = createDeferred<void>()
    let markReadStarted!: () => void
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve
    })
    const onUnauthorized = vi.fn()
    const response = createGatedJsonResponse(
      401,
      { success: false, code: 'AUTH_SESSION_REVOKED', error: 'Revoked' },
      gate.promise,
      () => markReadStarted(),
    )

    const pending = fetchWithWebAuthRefresh(async () => response, {
      baseURL: '/api',
      onUnauthorized,
    })

    await readStarted
    await notifyAuthSessionChanged()
    gate.resolve()

    await expect(pending).resolves.toBe(response)
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('re-checks the auth session after parsing a replayed 401 before clearing', async () => {
    const gate = createDeferred<void>()
    let markReadStarted!: () => void
    const readStarted = new Promise<void>((resolve) => {
      markReadStarted = resolve
    })
    const onUnauthorized = vi.fn()
    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const retryResponse = createGatedJsonResponse(
      401,
      { success: false, code: 'AUTH_TOKEN_MISSING', error: 'Missing' },
      gate.promise,
      () => markReadStarted(),
    )
    let attempts = 0

    const pending = fetchWithWebAuthRefresh(
      async () => {
        attempts += 1
        return attempts === 1
          ? new Response(
              JSON.stringify({ success: false, code: 'AUTH_TOKEN_EXPIRED', error: 'Expired' }),
              { status: 401, headers: { 'Content-Type': 'application/json' } },
            )
          : retryResponse
      },
      { baseURL: '/api', onUnauthorized },
    )

    await readStarted
    await notifyAuthSessionChanged()
    gate.resolve()

    await expect(pending).resolves.toBe(retryResponse)
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('shares one pending refresh barrier and blocks new refreshes until it settles', async () => {
    const gate = createDeferred<Response>()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(gate.promise)
    const refresh = refreshWebSession('/api')
    const first = notifyAuthSessionChanged()
    const second = notifyAuthSessionChanged()

    let secondSettled = false
    void second.then(() => {
      secondSettled = true
    })
    await Promise.resolve()
    expect(secondSettled).toBe(false)

    await expect(refreshWebSession('/api')).resolves.toBe('transient_error')
    expect(fetchSpy).toHaveBeenCalledTimes(1)

    gate.resolve(
      new Response(JSON.stringify({ success: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    await refresh
    await Promise.all([first, second])
    expect(secondSettled).toBe(true)
  })

  it('clears the session for account-terminal 403/423 responses without refreshing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const onUnauthorized = vi.fn()

    await expect(
      fetchWithWebAuthRefresh(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              code: 'AUTH_ACCOUNT_DISABLED',
              error: 'Account disabled',
            }),
            { status: 403, headers: { 'Content-Type': 'application/json' } },
          ),
        { baseURL: '/api', onUnauthorized },
      ),
    ).rejects.toMatchObject({
      authRefreshOutcome: 'unauthorized',
      code: 'AUTH_ACCOUNT_DISABLED',
    })

    await expect(
      fetchWithWebAuthRefresh(
        async () =>
          new Response(
            JSON.stringify({
              success: false,
              code: 'AUTH_ACCOUNT_PENDING',
              error: 'Account pending approval',
            }),
            { status: 423, headers: { 'Content-Type': 'application/json' } },
          ),
        { baseURL: '/api', onUnauthorized },
      ),
    ).rejects.toMatchObject({
      authRefreshOutcome: 'unauthorized',
      code: 'AUTH_ACCOUNT_PENDING',
    })

    expect(onUnauthorized).toHaveBeenCalledTimes(2)
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  it('leaves non-terminal 403/423 responses untouched without refreshing or clearing', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const onUnauthorized = vi.fn()
    const gateway = new Response('<html>Forbidden</html>', {
      status: 403,
      headers: { 'Content-Type': 'text/html' },
    })
    const unknown = new Response(
      JSON.stringify({ success: false, code: 'AUTH_FUTURE_CODE', error: 'Unknown' }),
      { status: 423, headers: { 'Content-Type': 'application/json' } },
    )
    const business = new Response(
      JSON.stringify({ success: false, code: 'AUTH_PASSWORD_INCORRECT', error: 'Wrong' }),
      { status: 403, headers: { 'Content-Type': 'application/json' } },
    )

    await expect(
      fetchWithWebAuthRefresh(async () => gateway, { baseURL: '/api', onUnauthorized }),
    ).resolves.toBe(gateway)
    await expect(
      fetchWithWebAuthRefresh(async () => unknown, { baseURL: '/api', onUnauthorized }),
    ).resolves.toBe(unknown)
    await expect(
      fetchWithWebAuthRefresh(async () => business, { baseURL: '/api', onUnauthorized }),
    ).resolves.toBe(business)

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(onUnauthorized).not.toHaveBeenCalled()
  })
})
