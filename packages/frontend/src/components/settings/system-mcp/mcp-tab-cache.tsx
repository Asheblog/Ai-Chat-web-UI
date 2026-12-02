'use client'

import { createContext, useContext, useEffect, useMemo, type ReactNode } from 'react'
import { createInFlightDeduper, createTtlCache } from '@aichat/shared/cache-utils'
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

  const fetchCached = async <T,>(
    key: string,
    fetcher: () => Promise<T>,
    force?: boolean,
  ): Promise<T> => {
    if (force) {
      ttlCache.delete(key)
    } else {
      const hit = ttlCache.get(key) as T | undefined
      if (hit !== undefined) return hit
    }
    return deduper.run(key, async () => {
      const result = await fetcher()
      ttlCache.set(key, result)
      return result
    }) as Promise<T>
  }

  return {
    listInstallations: (options) =>
      fetchCached('installations', () => mcpApi.listInstallations(), options?.force),
    listConnections: (options) =>
      fetchCached('connections', () => mcpApi.listConnections(), options?.force),
    listBindings: (options) =>
      fetchCached('bindings', () => mcpApi.listBindings(), options?.force),
    listSecrets: (params, options) => {
      const key = `secrets:${params?.scope ?? ''}:${params?.kind ?? ''}`
      return fetchCached(key, () => secretVaultApi.listSecrets(params), options?.force)
    },
    invalidate: (prefix) => {
      ttlCache.invalidateWhere((key) => key === prefix || key.startsWith(`${prefix}:`))
    },
    clearAll: () => {
      ttlCache.clear()
      deduper.clear()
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
    return () => {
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
