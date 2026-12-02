'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { createInFlightDeduper, createTtlCache } from '@aichat/shared/cache-utils'
import * as mcpApi from '@/features/mcp/api'
import { registerAccountResetHandler } from '@/store/account-reset'
import { useAuthStore } from '@/store/auth-store'
import type { McpBinding, McpConnection, McpToolView } from '@/types'

export type { McpToolView }

export interface McpConnectionOption {
  connectionId: number
  connectionName: string
  installationLabel: string
  enabled: boolean
  bindingId?: number
  updating?: boolean
}

export interface UseMcpSessionBindingsResult {
  mcpGlobalEnabled: boolean
  connectionOptions: McpConnectionOption[]
  sessionTools: McpToolView[]
  loading: boolean
  error: string | null
  ensureLoaded: () => Promise<void>
  toggleBinding: (connectionId: number, enabled: boolean) => Promise<void>
}

interface CachedSessionMcp {
  bindings: McpBinding[]
  tools: McpToolView[]
}

const MCP_CACHE_TTL_MS = 30_000
const userConnectionsCache = createTtlCache<string, McpConnection[]>({
  ttlMs: MCP_CACHE_TTL_MS,
  maxEntries: 8,
})
const userConnectionsDeduper = createInFlightDeduper<string, McpConnection[]>()
const sessionMcpCache = createTtlCache<string, CachedSessionMcp>({
  ttlMs: MCP_CACHE_TTL_MS,
  maxEntries: 32,
})
const sessionMcpDeduper = createInFlightDeduper<string, CachedSessionMcp>()
const mcpResetListeners = new Set<() => void>()

export const resetMcpSessionBindingsCache = (): void => {
  userConnectionsCache.clear()
  userConnectionsDeduper.clear()
  sessionMcpCache.clear()
  sessionMcpDeduper.clear()
  for (const listener of mcpResetListeners) {
    listener()
  }
}

registerAccountResetHandler(resetMcpSessionBindingsCache)

const buildConnectionOptions = (
  connections: McpConnection[],
  bindings: McpBinding[],
): McpConnectionOption[] => {
  const bindMap = new Map(bindings.map((b) => [b.connectionId, b]))
  return connections.map((c) => ({
    connectionId: c.id,
    connectionName: c.name,
    installationLabel: c.installation?.namespaceKey ?? String(c.installationId),
    enabled: bindMap.get(c.id)?.enabled ?? false,
    bindingId: bindMap.get(c.id)?.id,
  }))
}

export const useMcpSessionBindings = (
  sessionId?: number | null,
  systemSettings?: { mcpGlobalEnabled?: boolean } | null,
): UseMcpSessionBindingsResult => {
  const [connectionOptions, setConnectionOptions] = useState<McpConnectionOption[]>([])
  const [sessionTools, setSessionTools] = useState<McpToolView[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [loadRequested, setLoadRequested] = useState(false)

  const actorState = useAuthStore((state) => state.actorState)
  const actorUserId = useAuthStore((state) => state?.user?.id ?? null)
  const isAuthenticated = actorState === 'authenticated'
  const hasSession = Boolean(sessionId)
  const mcpGlobalEnabled = systemSettings?.mcpGlobalEnabled ?? true
  const actorScope = actorUserId != null ? `user:${actorUserId}` : 'auth'
  const sessionCacheKey = sessionId ? `${actorScope}:session:${sessionId}` : null

  const optionsRef = useRef(connectionOptions)
  optionsRef.current = connectionOptions
  const loadedKeyRef = useRef<string | null>(null)
  const currentSessionKeyRef = useRef<string | null>(sessionCacheKey)
  currentSessionKeyRef.current = sessionCacheKey

  useEffect(() => {
    const onAccountReset = () => {
      loadedKeyRef.current = null
      setLoadRequested(false)
      setConnectionOptions([])
      setSessionTools([])
      setError(null)
    }
    mcpResetListeners.add(onAccountReset)
    return () => {
      mcpResetListeners.delete(onAccountReset)
    }
  }, [])

  useEffect(() => {
    setLoadRequested(false)
    setError(null)
    if (!isAuthenticated || !hasSession || !mcpGlobalEnabled || !sessionCacheKey) {
      loadedKeyRef.current = null
      setConnectionOptions([])
      setSessionTools([])
      return
    }
    const cachedConns = userConnectionsCache.get(actorScope)
    const cachedSession = sessionMcpCache.get(sessionCacheKey)
    if (cachedConns && cachedSession) {
      setConnectionOptions(buildConnectionOptions(cachedConns, cachedSession.bindings))
      setSessionTools(cachedSession.tools)
      loadedKeyRef.current = sessionCacheKey
    } else {
      loadedKeyRef.current = null
      setConnectionOptions([])
      setSessionTools([])
    }
  }, [actorScope, hasSession, isAuthenticated, mcpGlobalEnabled, sessionCacheKey])

  const load = useCallback(async () => {
    if (!isAuthenticated || !hasSession || !mcpGlobalEnabled || !sessionId || !sessionCacheKey) {
      setConnectionOptions([])
      setSessionTools([])
      return
    }
    const cachedConns = userConnectionsCache.get(actorScope)
    const cachedSession = sessionMcpCache.get(sessionCacheKey)
    if (cachedConns && cachedSession) {
      setConnectionOptions(buildConnectionOptions(cachedConns, cachedSession.bindings))
      setSessionTools(cachedSession.tools)
      loadedKeyRef.current = sessionCacheKey
      return
    }

    setLoading(true)
    setError(null)
    try {
      const connectionsPromise = cachedConns
        ? Promise.resolve(cachedConns)
        : userConnectionsDeduper.run(actorScope, async () => {
            const connRes = await mcpApi.listConnections({ mine: true })
            const list = connRes.data ?? []
            userConnectionsCache.set(actorScope, list)
            return list
          })

      const sessionDataPromise = cachedSession
        ? Promise.resolve(cachedSession)
        : sessionMcpDeduper.run(sessionCacheKey, async () => {
            const [bindRes, toolsRes] = await Promise.all([
              mcpApi.listBindings({ scopeType: 'session', scopeId: String(sessionId) }),
              mcpApi.listSessionTools(sessionId),
            ])
            const payload: CachedSessionMcp = {
              bindings: bindRes.data ?? [],
              tools: toolsRes.data ?? [],
            }
            sessionMcpCache.set(sessionCacheKey, payload)
            return payload
          })

      const [connections, sessionData] = await Promise.all([
        connectionsPromise,
        sessionDataPromise,
      ])

      if (currentSessionKeyRef.current === sessionCacheKey) {
        setConnectionOptions(buildConnectionOptions(connections, sessionData.bindings))
        setSessionTools(sessionData.tools)
        loadedKeyRef.current = sessionCacheKey
      }
    } catch (err: any) {
      if (currentSessionKeyRef.current === sessionCacheKey) {
        loadedKeyRef.current = null
        setError(err?.response?.data?.error || err?.message || '加载 MCP 数据失败')
      }
    } finally {
      setLoading(false)
    }
  }, [actorScope, hasSession, isAuthenticated, mcpGlobalEnabled, sessionCacheKey, sessionId])

  useEffect(() => {
    if (!loadRequested) return
    void load()
  }, [load, loadRequested])

  const ensureLoaded = useCallback(async () => {
    setLoadRequested(true)
    await load()
  }, [load])

  const toggleBinding = useCallback(async (connectionId: number, enabled: boolean) => {
    if (!sessionId || !isAuthenticated) return

    const option = optionsRef.current.find((o) => o.connectionId === connectionId)
    if (!option) return

    const prev = optionsRef.current
    setConnectionOptions((current) =>
      current.map((o) => (o.connectionId === connectionId ? { ...o, enabled, updating: true } : o)),
    )

    try {
      let nextBindingId = option.bindingId
      let nextTools: McpToolView[] = []
      if (option.bindingId) {
        const res = await mcpApi.updateBinding(option.bindingId, { enabled })
        const toolsRes = await mcpApi.listSessionTools(sessionId)
        nextTools = toolsRes.data ?? []
        setSessionTools(nextTools)
        const updatedBinding = res.data
        nextBindingId = updatedBinding?.id ?? option.bindingId
        setConnectionOptions((current) =>
          current.map((o) =>
            o.connectionId === connectionId
              ? { ...o, enabled, updating: false, bindingId: nextBindingId }
              : o,
          ),
        )
      } else {
        const res = await mcpApi.createBinding({
          connectionId,
          scopeType: 'session',
          scopeId: String(sessionId),
          enabled,
        })
        const toolsRes = await mcpApi.listSessionTools(sessionId)
        nextTools = toolsRes.data ?? []
        setSessionTools(nextTools)
        nextBindingId = res.data?.id
        setConnectionOptions((current) =>
          current.map((o) =>
            o.connectionId === connectionId
              ? { ...o, enabled, updating: false, bindingId: nextBindingId }
              : o,
          ),
        )
      }

      if (sessionCacheKey) {
        const cached = sessionMcpCache.get(sessionCacheKey)
        if (cached) {
          const nextBindings = cached.bindings.some((b) => b.connectionId === connectionId)
            ? cached.bindings.map((b) =>
                b.connectionId === connectionId
                  ? { ...b, enabled, id: nextBindingId ?? b.id }
                  : b,
              )
            : [
                ...cached.bindings,
                {
                  id: nextBindingId ?? 0,
                  connectionId,
                  scopeType: 'session' as const,
                  scopeId: String(sessionId),
                  enabled,
                  createdAt: new Date().toISOString(),
                  updatedAt: new Date().toISOString(),
                },
              ]
          sessionMcpCache.set(sessionCacheKey, { bindings: nextBindings, tools: nextTools })
        }
      }
    } catch {
      setConnectionOptions(
        prev.map((o) =>
          o.connectionId === connectionId ? { ...o, updating: false, enabled: !enabled } : o,
        ),
      )
    }
  }, [isAuthenticated, sessionCacheKey, sessionId])

  return {
    mcpGlobalEnabled,
    connectionOptions,
    sessionTools,
    loading,
    error,
    ensureLoaded,
    toggleBinding,
  }
}
