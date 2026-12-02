'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import { notifyMcpCacheChanged } from '@/api/mcp-cache-invalidation'
import * as mcpApi from '@/features/mcp/api'
import { useAuthStore } from '@/store/auth-store'
import type { McpBinding, McpConnection, McpToolView } from '@/types'
import {
  dropSessionMcpCache,
  mergeCachedSessionBinding,
  mergeSessionBindingCache,
  readMcpSessionCache,
  readMcpSessionData,
  subscribeMcpSessionBindingsReset,
} from './mcp-session-bindings-cache'

export type { McpToolView }
export { resetMcpSessionBindingsCache } from './mcp-session-bindings-cache'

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
  // 未登录时没有可用的会话缓存键：登出后迟到的 toggle 回调据此跳过状态回填。
  const sessionCacheKey = sessionId && isAuthenticated ? `${actorScope}:session:${sessionId}` : null

  const optionsRef = useRef(connectionOptions)
  optionsRef.current = connectionOptions
  const loadedKeyRef = useRef<string | null>(null)
  const currentSessionKeyRef = useRef<string | null>(sessionCacheKey)
  currentSessionKeyRef.current = sessionCacheKey

  useEffect(() => subscribeMcpSessionBindingsReset(() => {
    loadedKeyRef.current = null
    setLoadRequested(false)
    setConnectionOptions([])
    setSessionTools([])
    setError(null)
  }), [])

  useEffect(() => {
    setLoadRequested(false)
    setError(null)
    if (!isAuthenticated || !hasSession || !mcpGlobalEnabled || !sessionCacheKey) {
      loadedKeyRef.current = null
      setConnectionOptions([])
      setSessionTools([])
      return
    }
    const cached = readMcpSessionCache(actorScope, sessionCacheKey)
    if (cached.connections && cached.session) {
      setConnectionOptions(buildConnectionOptions(cached.connections, cached.session.bindings))
      setSessionTools(cached.session.tools)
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
    const cached = readMcpSessionCache(actorScope, sessionCacheKey)
    if (cached.connections && cached.session) {
      setConnectionOptions(buildConnectionOptions(cached.connections, cached.session.bindings))
      setSessionTools(cached.session.tools)
      loadedKeyRef.current = sessionCacheKey
      return
    }

    setLoading(true)
    setError(null)
    try {
      const result = await readMcpSessionData({ actorScope, sessionId, sessionCacheKey })
      if (result.current && currentSessionKeyRef.current === sessionCacheKey) {
        setConnectionOptions(buildConnectionOptions(result.connections, result.session.bindings))
        setSessionTools(result.session.tools)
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

    let nextBindingId = option.bindingId
    try {
      if (option.bindingId) {
        const res = await mcpApi.updateBinding(option.bindingId, { enabled })
        nextBindingId = res.data?.id ?? option.bindingId
      } else {
        const res = await mcpApi.createBinding({
          connectionId,
          scopeType: 'session',
          scopeId: String(sessionId),
          enabled,
        })
        nextBindingId = res.data?.id
      }
    } catch {
      if (currentSessionKeyRef.current === sessionCacheKey) {
        setConnectionOptions(
          prev.map((o) =>
            o.connectionId === connectionId ? { ...o, updating: false, enabled: !enabled } : o,
          ),
        )
      }
      return
    }

    // 绑定已持久化：先就地更新缓存与状态，再广播；后续派生失败不回滚绑定。
    if (sessionCacheKey) {
      mergeCachedSessionBinding({
        sessionCacheKey,
        sessionId,
        connectionId,
        enabled,
        bindingId: nextBindingId,
      })
    }
    notifyMcpCacheChanged({ domains: ['bindings'], source: 'session-bindings' })
    if (currentSessionKeyRef.current === sessionCacheKey) {
      setConnectionOptions((current) =>
        current.map((o) =>
          o.connectionId === connectionId
            ? { ...o, enabled, updating: false, bindingId: nextBindingId }
            : o,
        ),
      )
    }

    try {
      const toolsRes = await mcpApi.listSessionTools(sessionId)
      const nextTools = toolsRes.data ?? []
      if (sessionCacheKey) {
        mergeSessionBindingCache({
          sessionCacheKey,
          sessionId,
          connectionId,
          enabled,
          bindingId: nextBindingId,
          tools: nextTools,
        })
      }
      // 会话已切换时，迟到的结果只回写旧会话缓存，不污染当前视图。
      if (currentSessionKeyRef.current === sessionCacheKey) {
        setSessionTools(nextTools)
      }
    } catch {
      // 工具派生失败：保留已成功的绑定，只让本会话缓存失效，下一次加载重拉。
      if (sessionCacheKey) {
        dropSessionMcpCache(sessionCacheKey)
      }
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
