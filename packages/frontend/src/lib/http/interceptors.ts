import type {
  AxiosInstance,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from 'axios'
import { FrontendLogger as log } from '@/lib/logger'
import {
  classifyAuthFailureCode,
  getAuthSessionGeneration,
  refreshWebSession,
  type WebRefreshResult,
} from './auth-refresh'

type MetadataConfig = InternalAxiosRequestConfig & {
  metadata?: { start: number }
  _authRetried?: boolean
  /** 请求发起时的会话代际，用于丢弃登录/登出后的过期回复 */
  _authSessionGeneration?: number
}

export interface InterceptorHooks {
  onUnauthorized?: () => void
}

const SKIPPED_AUTH_REFRESH_PATH_RE = /(?:^|\/)auth\/(login|register|refresh|logout)(?:$|[/?#])/i

const shouldSkipAuthRefresh = (url?: string, errorCode?: unknown): boolean => {
  if (errorCode === 'AUTH_PASSWORD_INCORRECT') {
    return true
  }
  if (!url) {
    return false
  }
  return SKIPPED_AUTH_REFRESH_PATH_RE.test(url)
}

const annotateAuthOutcome = (error: unknown, outcome: WebRefreshResult) => {
  if (error && typeof error === 'object') {
    ;(error as { authRefreshOutcome?: WebRefreshResult }).authRefreshOutcome = outcome
  }
}

export const applyDefaultInterceptors = (
  instance: AxiosInstance,
  hooks?: InterceptorHooks,
) => {
  instance.interceptors.request.use(
    (config: InternalAxiosRequestConfig) => {
      const withMeta = config as MetadataConfig
      withMeta.metadata = { start: Date.now() }
      withMeta._authSessionGeneration = getAuthSessionGeneration()
      try {
        log.debug(
          'HTTP Request',
          config.method?.toUpperCase(),
          `${config.baseURL || ''}${config.url || ''}`,
          {
            headers: config.headers,
            params: config.params,
          },
        )
      } catch {
        // ignore logging failures
      }
      return config
    },
    (error) => Promise.reject(error),
  )

  instance.interceptors.response.use(
    (response: AxiosResponse) => {
      try {
        const meta = (response.config as MetadataConfig).metadata
        const start = meta?.start || Date.now()
        log.debug(
          'HTTP Response',
          response.status,
          response.statusText,
          'in',
          `${Date.now() - start}ms`,
          {
            url: `${response.config.baseURL || ''}${response.config.url || ''}`,
          },
        )
      } catch {
        // ignore logging failures
      }
      return response
    },
    async (error) => {
      try {
        const cfg = (error?.config || {}) as MetadataConfig
        const start = cfg.metadata?.start || Date.now()
        log.error(
          'HTTP Error',
          error?.message,
          'in',
          `${Date.now() - start}ms`,
          {
            url: `${cfg.baseURL || ''}${cfg.url || ''}`,
            status: error?.response?.status,
            data: error?.response?.data,
          },
        )
      } catch {
        // ignore logging failures
      }
      const status = error?.response?.status
      if (status === 401 || status === 403 || status === 423) {
        const config = error?.config as MetadataConfig | undefined
        const errorCode = error?.response?.data?.code
        const requestGeneration = config?._authSessionGeneration
        if (
          typeof requestGeneration === 'number' &&
          requestGeneration !== getAuthSessionGeneration()
        ) {
          // 登录/登出已切换会话：旧会话的 401 不再刷新，也不能触发全局登出
          return Promise.reject(error)
        }
        if (status !== 401) {
          // 403/423 只消费已知终态码（禁用、待审批）；网关、登录/注册等业务 403 保持原样
          if (
            !shouldSkipAuthRefresh(config?.url, errorCode) &&
            classifyAuthFailureCode(errorCode) === 'terminal'
          ) {
            annotateAuthOutcome(error, 'unauthorized')
            hooks?.onUnauthorized?.()
          }
          return Promise.reject(error)
        }
        if (shouldSkipAuthRefresh(config?.url, errorCode)) {
          return Promise.reject(error)
        }
        const failureKind = classifyAuthFailureCode(errorCode)
        if (failureKind === 'business' || failureKind === 'unknown') {
          // 业务校验失败或未知结构码：交还调用方，不刷新也不登出（参照桌面端）
          return Promise.reject(error)
        }
        if (failureKind === 'terminal') {
          annotateAuthOutcome(error, 'unauthorized')
          hooks?.onUnauthorized?.()
          return Promise.reject(error)
        }
        if (config && !config._authRetried) {
          config._authRetried = true
          const outcome = await refreshWebSession(config.baseURL || instance.defaults.baseURL)
          if (config._authSessionGeneration !== getAuthSessionGeneration()) {
            return Promise.reject(error)
          }
          if (outcome === 'refreshed') {
            return instance.request(config)
          }
          annotateAuthOutcome(error, outcome)
          if (outcome === 'unauthorized') {
            hooks?.onUnauthorized?.()
          }
          return Promise.reject(error)
        }
        const retryFailureKind = classifyAuthFailureCode(errorCode)
        if (
          retryFailureKind === 'business' ||
          retryFailureKind === 'unknown' ||
          retryFailureKind === 'legacy'
        ) {
          // 刷新成功后的重放仍无明确 token/终态码：保留会话，不做全局登出
          return Promise.reject(error)
        }
        annotateAuthOutcome(error, 'unauthorized')
        hooks?.onUnauthorized?.()
      }
      return Promise.reject(error)
    },
  )
}
