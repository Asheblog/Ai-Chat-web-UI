import { AxiosError, type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHttpClient } from '@/lib/http/client'
import { resetWebRefreshStateForTests } from '@/lib/http/auth-refresh'

function makeAxiosResponse(
  config: InternalAxiosRequestConfig,
  status: number,
  data: unknown,
) {
  return {
    data,
    status,
    statusText: status === 200 ? 'OK' : 'Error',
    headers: {},
    config,
  }
}

function makeAxios401(
  config: InternalAxiosRequestConfig,
  data: unknown = { success: false, code: 'AUTH_TOKEN_EXPIRED', error: 'Access token expired' },
) {
  return new AxiosError(
    'Request failed with status code 401',
    'ERR_BAD_REQUEST',
    config,
    undefined,
    makeAxiosResponse(config, 401, data) as any,
  )
}

function createDeferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

describe('Axios 401 single-flight refresh interceptor', () => {
  beforeEach(() => {
    resetWebRefreshStateForTests()
  })

  afterEach(() => {
    resetWebRefreshStateForTests()
    vi.restoreAllMocks()
  })

  it('deduplicates concurrent 401s into a single /auth/refresh and replays all requests', async () => {
    const refreshDeferred = createDeferred<Response>()
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockReturnValue(refreshDeferred.promise)

    const onUnauthorized = vi.fn()
    const client = createHttpClient({ baseURL: '/api' }, { onUnauthorized })

    let refreshed = false
    const attempts = new Map<string, number>()
    const adapter: AxiosAdapter = async (config) => {
      const key = config.url || ''
      attempts.set(key, (attempts.get(key) ?? 0) + 1)
      if (!refreshed) {
        throw makeAxios401(config)
      }
      return makeAxiosResponse(config, 200, { ok: key })
    }
    client.defaults.adapter = adapter

    const p1 = client.get('/sessions')
    const p2 = client.get('/models')
    const p3 = client.get('/settings')

    await vi.waitFor(() => {
      expect(fetchSpy).toHaveBeenCalledTimes(1)
    })

    expect(fetchSpy).toHaveBeenCalledWith(
      '/api/auth/refresh',
      expect.objectContaining({
        method: 'POST',
        credentials: 'include',
        body: '{}',
        headers: expect.objectContaining({
          Accept: 'application/json',
          'Content-Type': 'application/json',
          'X-Client-Type': 'web',
        }),
      }),
    )

    refreshed = true
    refreshDeferred.resolve(
      new Response(JSON.stringify({ success: true, data: { token: 'new-access' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )

    const results = await Promise.all([p1, p2, p3])
    expect(results.map((r) => r.data)).toEqual([
      { ok: '/sessions' },
      { ok: '/models' },
      { ok: '/settings' },
    ])
    expect(attempts.get('/sessions')).toBe(2)
    expect(attempts.get('/models')).toBe(2)
    expect(attempts.get('/settings')).toBe(2)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('respects custom baseURL when refreshing and transparently replays', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const onUnauthorized = vi.fn()
    const client = createHttpClient({ baseURL: 'https://chat.example.com/api/' }, { onUnauthorized })

    let count = 0
    client.defaults.adapter = async (config) => {
      count += 1
      if (count === 1) throw makeAxios401(config)
      return makeAxiosResponse(config, 200, { recovered: true })
    }

    const res = await client.get('/auth/me')
    expect(res.data).toEqual({ recovered: true })
    expect(fetchSpy).toHaveBeenCalledWith(
      'https://chat.example.com/api/auth/refresh',
      expect.objectContaining({ method: 'POST', credentials: 'include' }),
    )
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('preserves session without calling onUnauthorized on transient 5xx or network refresh errors', async () => {
    const onUnauthorized = vi.fn()
    const client = createHttpClient({ baseURL: '/api' }, { onUnauthorized })
    client.defaults.adapter = async (config) => {
      throw makeAxios401(config)
    }

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(JSON.stringify({ success: false, error: 'Bad Gateway' }), { status: 502 }),
    )

    await expect(client.get('/sessions')).rejects.toMatchObject({
      authRefreshOutcome: 'transient_error',
    })
    expect(onUnauthorized).not.toHaveBeenCalled()

    vi.spyOn(globalThis, 'fetch').mockRejectedValueOnce(new TypeError('Failed to fetch'))

    await expect(client.get('/sessions')).rejects.toMatchObject({
      authRefreshOutcome: 'transient_error',
    })
    expect(onUnauthorized).not.toHaveBeenCalled()
  })

  it('invokes onUnauthorized when refresh returns 401 or 403', async () => {
    const onUnauthorized = vi.fn()
    const client = createHttpClient({ baseURL: '/api' }, { onUnauthorized })
    client.defaults.adapter = async (config) => {
      throw makeAxios401(config)
    }

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ success: false, code: 'AUTH_REFRESH_EXPIRED', error: 'Expired' }),
        { status: 401, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    await expect(client.get('/sessions')).rejects.toMatchObject({
      authRefreshOutcome: 'unauthorized',
    })
    expect(onUnauthorized).toHaveBeenCalledTimes(1)

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({ success: false, code: 'AUTH_ACCOUNT_DISABLED', error: 'Disabled' }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
    )

    await expect(client.get('/sessions')).rejects.toMatchObject({
      authRefreshOutcome: 'unauthorized',
    })
    expect(onUnauthorized).toHaveBeenCalledTimes(2)
  })

  it('does not loop refresh when a replayed request still returns 401', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ success: true, data: {} }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    )
    const onUnauthorized = vi.fn()
    const client = createHttpClient({ baseURL: '/api' }, { onUnauthorized })

    let calls = 0
    client.defaults.adapter = async (config) => {
      calls += 1
      throw makeAxios401(config)
    }

    await expect(client.get('/sessions')).rejects.toBeInstanceOf(AxiosError)
    expect(calls).toBe(2)
    expect(fetchSpy).toHaveBeenCalledTimes(1)
    expect(onUnauthorized).toHaveBeenCalledTimes(1)
  })

  it('skips refresh and onUnauthorized for auth lifecycle endpoints and AUTH_PASSWORD_INCORRECT', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const onUnauthorized = vi.fn()
    const client = createHttpClient({ baseURL: '/api' }, { onUnauthorized })

    client.defaults.adapter = async (config) => {
      if (config.url === '/auth/password') {
        throw makeAxios401(config, {
          success: false,
          code: 'AUTH_PASSWORD_INCORRECT',
          error: '当前密码错误',
        })
      }
      throw makeAxios401(config)
    }

    for (const url of ['/auth/login', '/auth/register', '/auth/refresh', '/auth/logout', '/auth/password']) {
      await expect(client.post(url, {})).rejects.toBeInstanceOf(AxiosError)
    }

    expect(fetchSpy).not.toHaveBeenCalled()
    expect(onUnauthorized).not.toHaveBeenCalled()
  })
})
