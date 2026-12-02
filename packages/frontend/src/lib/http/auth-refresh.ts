export type WebRefreshResult = 'refreshed' | 'unauthorized' | 'transient_error'

export interface AuthRefreshAnnotatedError extends Error {
  status?: number
  code?: string
  authRefreshOutcome?: WebRefreshResult
}

const DEFAULT_REFRESH_TIMEOUT_MS = 15000

let inFlightRefresh: Promise<WebRefreshResult> | null = null

export function resolveApiBaseUrl(baseURL?: string): string {
  const raw =
    typeof baseURL === 'string' && baseURL.trim().length > 0
      ? baseURL.trim()
      : process.env.NEXT_PUBLIC_API_URL || '/api'
  return raw.replace(/\/+$/, '')
}

export function isTransientAuthRefreshError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as { authRefreshOutcome?: unknown; code?: unknown }
  return (
    record.authRefreshOutcome === 'transient_error' ||
    record.code === 'AUTH_REFRESH_TRANSIENT_ERROR'
  )
}

function createAbortError(): Error {
  const err = new Error('Aborted')
  err.name = 'AbortError'
  return err
}

function createUnauthorizedError(): AuthRefreshAnnotatedError {
  const err: AuthRefreshAnnotatedError = new Error('Unauthorized')
  err.status = 401
  err.authRefreshOutcome = 'unauthorized'
  return err
}

function createTransientRefreshError(): AuthRefreshAnnotatedError {
  const err: AuthRefreshAnnotatedError = new Error('登录状态刷新暂时失败，请稍后重试')
  err.status = 503
  err.code = 'AUTH_REFRESH_TRANSIENT_ERROR'
  err.authRefreshOutcome = 'transient_error'
  return err
}

async function performWebRefresh(baseURL?: string): Promise<WebRefreshResult> {
  const refreshUrl = `${resolveApiBaseUrl(baseURL)}/auth/refresh`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), DEFAULT_REFRESH_TIMEOUT_MS)

  try {
    const response = await fetch(refreshUrl, {
      method: 'POST',
      credentials: 'include',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'X-Client-Type': 'web',
      },
      body: '{}',
      signal: controller.signal,
    })

    if (response.status === 401 || response.status === 403) {
      return 'unauthorized'
    }

    if (response.ok) {
      const contentType = response.headers?.get?.('content-type') || ''
      if (contentType.toLowerCase().includes('application/json') && typeof response.json === 'function') {
        try {
          const payload = (await response.json()) as { success?: unknown } | null
          if (payload && typeof payload === 'object' && payload.success === false) {
            return 'unauthorized'
          }
        } catch {
          // Non-JSON or empty 2xx body is treated as refreshed when status is ok
        }
      }
      return 'refreshed'
    }

    return 'transient_error'
  } catch {
    return 'transient_error'
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Single-flight web session refresh using the HttpOnly `refresh_token` cookie.
 * Concurrent 401 callers share a single `POST /api/auth/refresh` network request.
 */
export function refreshWebSession(baseURL?: string): Promise<WebRefreshResult> {
  if (inFlightRefresh) {
    return inFlightRefresh
  }

  const current = performWebRefresh(baseURL)
  inFlightRefresh = current
  void current.finally(() => {
    if (inFlightRefresh === current) {
      inFlightRefresh = null
    }
  })
  return current
}

export interface FetchWithAuthRefreshOptions {
  baseURL?: string
  onUnauthorized?: () => void
  signal?: AbortSignal
}

/**
 * Wraps an authenticated raw `fetch` call with single-flight 401 refresh and one replay.
 * Preserves the session (does not invoke `onUnauthorized`) on transient refresh failures.
 */
export async function fetchWithWebAuthRefresh(
  execute: () => Promise<Response>,
  options?: FetchWithAuthRefreshOptions,
): Promise<Response> {
  let response = await execute()
  if (response.status !== 401) {
    return response
  }

  const outcome = await refreshWebSession(options?.baseURL)
  if (options?.signal?.aborted) {
    throw createAbortError()
  }

  if (outcome === 'refreshed') {
    response = await execute()
    if (response.status === 401) {
      options?.onUnauthorized?.()
      throw createUnauthorizedError()
    }
    return response
  }

  if (outcome === 'unauthorized') {
    options?.onUnauthorized?.()
    throw createUnauthorizedError()
  }

  throw createTransientRefreshError()
}

export function resetWebRefreshStateForTests(): void {
  inFlightRefresh = null
}
