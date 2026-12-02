import type {
  AxiosInstance,
  AxiosResponse,
  InternalAxiosRequestConfig,
} from 'axios'
import { FrontendLogger as log } from '@/lib/logger'
import { refreshWebSession, type WebRefreshResult } from './auth-refresh'

type MetadataConfig = InternalAxiosRequestConfig & {
  metadata?: { start: number }
  _authRetried?: boolean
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
      if (error?.response?.status === 401) {
        const config = error?.config as MetadataConfig | undefined
        const errorCode = error?.response?.data?.code
        if (shouldSkipAuthRefresh(config?.url, errorCode)) {
          return Promise.reject(error)
        }
        if (config && !config._authRetried) {
          config._authRetried = true
          const outcome = await refreshWebSession(config.baseURL || instance.defaults.baseURL)
          if (outcome === 'refreshed') {
            return instance.request(config)
          }
          annotateAuthOutcome(error, outcome)
          if (outcome === 'unauthorized') {
            hooks?.onUnauthorized?.()
          }
          return Promise.reject(error)
        }
        annotateAuthOutcome(error, 'unauthorized')
        hooks?.onUnauthorized?.()
      }
      return Promise.reject(error)
    },
  )
}
