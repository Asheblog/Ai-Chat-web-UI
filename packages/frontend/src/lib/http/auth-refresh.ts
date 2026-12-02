export type WebRefreshResult = 'refreshed' | 'unauthorized' | 'transient_error'

export interface AuthRefreshAnnotatedError extends Error {
  status?: number
  code?: string
  authRefreshOutcome?: WebRefreshResult
}

/**
 * 401 的处置分类：
 * - refresh：明确的可刷新 access-token 码
 * - legacy：无结构化 code（旧后端），兼容刷新一次
 * - terminal：明确终态码，立即清会话
 * - business：表单业务校验失败，交还调用方
 * - unknown：结构化但未知的 code，参照桌面端不刷新、不登出
 */
export type AuthFailureKind = 'refresh' | 'legacy' | 'terminal' | 'business' | 'unknown'

const REFRESHABLE_AUTH_CODES = new Set([
  'AUTH_TOKEN_EXPIRED',
  'AUTH_TOKEN_INVALID',
  'AUTH_TOKEN_MISSING',
])

const TERMINAL_AUTH_CODES = new Set([
  'AUTH_SESSION_REVOKED',
  'AUTH_REFRESH_INVALID',
  'AUTH_REFRESH_EXPIRED',
  'AUTH_ACCOUNT_DISABLED',
  'AUTH_ACCOUNT_PENDING',
])

const BUSINESS_AUTH_CODES = new Set(['AUTH_PASSWORD_INCORRECT', 'AUTH_INVALID_CREDENTIALS'])

const DEFAULT_REFRESH_TIMEOUT_MS = 15000

let inFlightRefresh: Promise<WebRefreshResult> | null = null
let inFlightRefreshController: AbortController | null = null
let authSessionGeneration = 0
let authBarrier: Promise<void> | null = null

export const getAuthSessionGeneration = (): number => authSessionGeneration

/**
 * 登录成功、登出开始与会话终态时调用：
 * 递增会话代际，丢弃旧会话的单飞刷新结果，
 * 避免旧账号的 Set-Cookie 覆盖新会话，或旧请求把新会话踢下线。
 *
 * 返回在途刷新结算的 Promise：调用方（登录/登出发请求前）必须 await，
 * 保证迟到的刷新响应（连同其 Set-Cookie）先于新的认证请求生效。
 * 不 abort 在途刷新：让其正常完成轮换，避免服务端已轮换、客户端却丢掉新
 * refresh_token，导致后续登出无法按当前哈希撤销会话。
 */
export function notifyAuthSessionChanged(): Promise<void> {
  authSessionGeneration += 1
  const pending = inFlightRefresh
  inFlightRefresh = null
  if (!pending && !authBarrier) return Promise.resolve()

  // 并发的认证动作共用同一个待结算屏障：第二个动作不能因为刷新已被截走就提前放行
  const settled = pending
    ? pending.then(
        () => undefined,
        () => undefined,
      )
    : Promise.resolve()
  const chained = authBarrier ? authBarrier.then(() => settled) : settled
  authBarrier = chained
  void chained.then(() => {
    if (authBarrier === chained) {
      authBarrier = null
    }
  })
  return chained
}

export function classifyAuthFailureCode(code: unknown): AuthFailureKind {
  const normalized = typeof code === 'string' ? code.trim() : ''
  if (!normalized) return 'legacy'
  if (BUSINESS_AUTH_CODES.has(normalized)) return 'business'
  if (TERMINAL_AUTH_CODES.has(normalized)) return 'terminal'
  if (REFRESHABLE_AUTH_CODES.has(normalized)) return 'refresh'
  return 'unknown'
}

async function readAuthFailureCode(response: Response): Promise<string | undefined> {
  try {
    if (typeof response.clone !== 'function') return undefined
    const contentType = response.headers?.get?.('content-type') || ''
    if (!contentType.toLowerCase().includes('application/json')) return undefined
    const payload = (await response.clone().json()) as { code?: unknown } | null
    return payload && typeof payload === 'object' && typeof payload.code === 'string'
      ? payload.code
      : undefined
  } catch {
    return undefined
  }
}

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

function createUnauthorizedError(code?: string): AuthRefreshAnnotatedError {
  const err: AuthRefreshAnnotatedError = new Error('Unauthorized')
  err.status = 401
  err.authRefreshOutcome = 'unauthorized'
  if (code) err.code = code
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
  const controller = new AbortController()
  inFlightRefreshController = controller
  const timer = setTimeout(() => controller.abort(), DEFAULT_REFRESH_TIMEOUT_MS)

  try {
    // URL 解析也放进 try：该 promise 供登录/登出的屏障 await，必须永不 reject
    const refreshUrl = `${resolveApiBaseUrl(baseURL)}/auth/refresh`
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

    // 404/405：旧版后端没有刷新端点，按无法续期处理，回落到旧的登出行为
    if (response.status === 404 || response.status === 405) {
      return 'unauthorized'
    }

    // 刷新响应只有携带明确终态码才清理登录态；未知码/无码保持非破坏。
    const failureCode = await readAuthFailureCode(response)
    return classifyAuthFailureCode(failureCode) === 'terminal' ? 'unauthorized' : 'transient_error'
  } catch {
    return 'transient_error'
  } finally {
    clearTimeout(timer)
    if (inFlightRefreshController === controller) {
      inFlightRefreshController = null
    }
  }
}

/**
 * Single-flight web session refresh using the HttpOnly `refresh_token` cookie.
 * Concurrent 401 callers share a single `POST /api/auth/refresh` network request.
 */
export function refreshWebSession(baseURL?: string): Promise<WebRefreshResult> {
  if (authBarrier) {
    // 认证切换屏障未结算：不允许旧会话再发起刷新，避免其 Set-Cookie 覆盖新登录/登出
    return Promise.resolve('transient_error')
  }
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
 * Business 401 responses are returned untouched; terminal session 401 responses clear the session
 * without a pointless refresh; responses from before an auth session change are never replayed.
 */
export async function fetchWithWebAuthRefresh(
  execute: () => Promise<Response>,
  options?: FetchWithAuthRefreshOptions,
): Promise<Response> {
  const generation = getAuthSessionGeneration()
  let response = await execute()
  const status = response.status
  if (status !== 401 && status !== 403 && status !== 423) {
    return response
  }

  // 登录/登出后，旧会话的回复不应再刷新、重放或触发全局登出
  if (generation !== getAuthSessionGeneration()) {
    return response
  }

  const initialCode = await readAuthFailureCode(response)
  // 读 body 期间可能已登录/登出：任何终态处理之前再校验一次，避免错误清掉新登录
  if (generation !== getAuthSessionGeneration()) {
    return response
  }

  const failureKind = classifyAuthFailureCode(initialCode)
  if (status === 403 || status === 423) {
    // 与 Axios 对齐：仅账号终态码清会话；其余 403/423 原样返回，不触发刷新
    if (failureKind === 'terminal') {
      options?.onUnauthorized?.()
      throw createUnauthorizedError(initialCode)
    }
    return response
  }

  if (failureKind === 'business' || failureKind === 'unknown') {
    return response
  }
  if (failureKind === 'terminal') {
    options?.onUnauthorized?.()
    throw createUnauthorizedError(initialCode)
  }

  const outcome = await refreshWebSession(options?.baseURL)
  if (options?.signal?.aborted) {
    throw createAbortError()
  }
  if (generation !== getAuthSessionGeneration()) {
    return response
  }

  if (outcome === 'refreshed') {
    response = await execute()
    if (response.status === 403 || response.status === 423) {
      const replayCode = await readAuthFailureCode(response)
      if (generation !== getAuthSessionGeneration()) {
        return response
      }
      if (classifyAuthFailureCode(replayCode) === 'terminal') {
        options?.onUnauthorized?.()
        throw createUnauthorizedError(replayCode)
      }
      return response
    }
    if (response.status !== 401) {
      return response
    }
    if (generation !== getAuthSessionGeneration()) {
      return response
    }
    const retryCode = await readAuthFailureCode(response)
    if (generation !== getAuthSessionGeneration()) {
      return response
    }
    const retryKind = classifyAuthFailureCode(retryCode)
    // 无码/未知业务码保留会话（非破坏）；明确 token 码或终态码按 Desktop 一致处理为终态
    if (retryKind === 'business' || retryKind === 'unknown' || retryKind === 'legacy') {
      return response
    }
    options?.onUnauthorized?.()
    throw createUnauthorizedError(retryCode)
  }

  if (outcome === 'unauthorized') {
    options?.onUnauthorized?.()
    throw createUnauthorizedError(initialCode)
  }

  throw createTransientRefreshError()
}

export function resetWebRefreshStateForTests(): void {
  inFlightRefresh = null
  authBarrier = null
  const controller = inFlightRefreshController
  inFlightRefreshController = null
  if (controller) {
    try {
      controller.abort()
    } catch {
      // ignore abort failures
    }
  }
  authSessionGeneration = 0
}
