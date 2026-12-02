'use client'

import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { createInFlightDeduper, createTtlCache } from '@aichat/shared/cache-utils'
import {
  readMcpCacheRevision,
  subscribeMcpCacheChanges,
  type McpCacheDomain,
} from '@/api/mcp-cache-invalidation'
import * as mcpApi from '@/features/mcp/api'
import * as secretVaultApi from '@/features/secret-vault/api'
import { registerAccountResetHandler } from '@/store/account-reset'
import type { ApiResponse, McpBinding, McpConnection, McpInstallation, SecretView } from '@/types'

const MCP_TAB_CACHE_TTL_MS = 30_000

export interface McpTabCacheApi {
  listInstallations: (options?: { force?: boolean }) => Promise<ApiResponse<McpInstallation[]>>
  listConnections: (options?: { force?: boolean }) => Promise<ApiResponse<McpConnection[]>>
  listBindings: (options?: { force?: boolean }) => Promise<ApiResponse<McpBinding[]>>
  listSecrets: (
    params?: { scope?: string; kind?: string },
    options?: { force?: boolean },
  ) => Promise<ApiResponse<SecretView[]>>
  invalidate: (prefix: 'installations' | 'connections' | 'bindings' | 'secrets') => void
}

const directFallbackApi: McpTabCacheApi = {
  listInstallations: () => mcpApi.listInstallations(),
  listConnections: () => mcpApi.listConnections(),
  listBindings: () => mcpApi.listBindings(),
  listSecrets: (params) => secretVaultApi.listSecrets(params),
  invalidate: () => {},
}

const createScopedMcpTabCache = (): McpTabCacheApi & { clearAll: () => void } => {
  const ttlCache = createTtlCache<string, unknown>({ ttlMs: MCP_TAB_CACHE_TTL_MS, maxEntries: 32 })
  const deduper = createInFlightDeduper<string, unknown>()
  // 本实例本地代际：账户重置 / 卸载时仅 clear() 阻止不了旧在途读回填缓存。
  let epoch = 0

  const fetchCached = async <T,>(
    key: string,
    domains: readonly McpCacheDomain[],
    fetcher: () => Promise<T>,
    force?: boolean,
  ): Promise<T> => {
    if (force) {
      ttlCache.delete(key)
    } else {
      const hit = ttlCache.get(key) as T | undefined
      if (hit !== undefined) return hit
    }
    // 写入后版本推进即视为旧代际：本次结果不回填缓存（普通并发读仍由 deduper 合并）。
    const revisionsAtStart = domains.map((domain) => readMcpCacheRevision(domain))
    const epochAtStart = epoch
    return deduper.run(key, async () => {
      const result = await fetcher()
      const stillCurrent =
        epoch === epochAtStart &&
        domains.every((domain, index) => readMcpCacheRevision(domain) === revisionsAtStart[index])
      if (stillCurrent) {
        ttlCache.set(key, result)
      }
      return result
    }) as Promise<T>
  }

  return {
    listInstallations: (options) =>
      fetchCached('installations', [], () => mcpApi.listInstallations(), options?.force),
    listConnections: (options) =>
      fetchCached('connections', ['connections'], () => mcpApi.listConnections(), options?.force),
    listBindings: (options) =>
      fetchCached('bindings', ['bindings'], () => mcpApi.listBindings(), options?.force),
    listSecrets: (params, options) => {
      const key = `secrets:${params?.scope ?? ''}:${params?.kind ?? ''}`
      return fetchCached(key, [], () => secretVaultApi.listSecrets(params), options?.force)
    },
    invalidate: (prefix) => {
      ttlCache.invalidateWhere((key) => key === prefix || key.startsWith(`${prefix}:`))
      // 写入后旧的读请求不再可信：丢弃在途代际，后续读重新发起。
      deduper.clear()
      epoch += 1
    },
    clearAll: () => {
      ttlCache.clear()
      deduper.clear()
      epoch += 1
    },
  }
}

const McpTabCacheContext = createContext<McpTabCacheApi | null>(null)

export function McpTabCacheProvider({ children }: { children: ReactNode }) {
  const cache = useMemo(() => createScopedMcpTabCache(), [])

  useEffect(() => {
    const unregister = registerAccountResetHandler(() => {
      cache.clearAll()
    })
    const unsubscribe = subscribeMcpCacheChanges((change) => {
      // 保存后的派生刷新可能还在进行；收到写入成功信号就同步作废读缓存。
      if (change.domains.includes('bindings')) cache.invalidate('bindings')
      if (change.domains.includes('connections')) cache.invalidate('connections')
    })
    return () => {
      unsubscribe()
      unregister()
      cache.clearAll()
    }
  }, [cache])

  return (
    <McpTabCacheContext.Provider value={cache}>
      {children}
    </McpTabCacheContext.Provider>
  )
}

export const useMcpTabCache = (): McpTabCacheApi => {
  return useContext(McpTabCacheContext) ?? directFallbackApi
}
