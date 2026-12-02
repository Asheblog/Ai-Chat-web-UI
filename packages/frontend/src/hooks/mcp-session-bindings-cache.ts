/**
 * useMcpSessionBindings 的模块级读缓存。
 *
 * 与设置页 Sys MCP 各 tab 共享同一批 MCP 数据：写入成功后由 mcp-cache-invalidation 广播，
 * 本模块清空对应用户/会话缓存并推进在途代际，使旧读不再回填、下一次打开重新拉取。
 * 普通并发读仍由各自的 in-flight 去重器合并。
 */

import { createInFlightDeduper, createTtlCache } from '@aichat/shared/cache-utils'
import {
  advanceMcpCacheRevisions,
  readMcpCacheRevision,
  subscribeMcpCacheChanges,
  type McpCacheDomain,
} from '@/api/mcp-cache-invalidation'
import * as mcpApi from '@/features/mcp/api'
import { registerAccountResetHandler } from '@/store/account-reset'
import type { McpBinding, McpConnection, McpToolView } from '@/types'

export interface CachedSessionMcp {
  bindings: McpBinding[]
  tools: McpToolView[]
}

interface McpReadSnapshot {
  connections: number
  bindings: number
}

interface McpSessionReadResult {
  connections: McpConnection[]
  session: CachedSessionMcp
  /** false：读取期间另一端写入推进了版本，调用方不得落地这批结果。 */
  current: boolean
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
const resetListeners = new Set<() => void>()

const beginRead = (): McpReadSnapshot => ({
  connections: readMcpCacheRevision('connections'),
  bindings: readMcpCacheRevision('bindings'),
})

const isReadCurrent = (
  snapshot: McpReadSnapshot,
  domains: readonly McpCacheDomain[] = ['connections', 'bindings'],
): boolean => domains.every((domain) => readMcpCacheRevision(domain) === snapshot[domain])

export const resetMcpSessionBindingsCache = (): void => {
  userConnectionsCache.clear()
  userConnectionsDeduper.clear()
  sessionMcpCache.clear()
  sessionMcpDeduper.clear()
  // 仅 clear() 阻止不了旧在途读回填（同一账号退出重进仍会命中旧键），重置也要推进代际。
  advanceMcpCacheRevisions(['connections', 'bindings'])
  for (const listener of Array.from(resetListeners)) {
    listener()
  }
}

export const subscribeMcpSessionBindingsReset = (listener: () => void): (() => void) => {
  resetListeners.add(listener)
  return () => {
    resetListeners.delete(listener)
  }
}

registerAccountResetHandler(resetMcpSessionBindingsCache)

// 任何来源的写入都会推进版本：旧在途读不得再被新读复用。
// 设置页写入还要丢弃本端缓存；本端写入已就地更新缓存，只清在途代际。
subscribeMcpCacheChanges((change) => {
  const connectionsChanged = change.domains.includes('connections')
  const bindingsChanged = change.domains.includes('bindings')
  if (connectionsChanged) userConnectionsDeduper.clear()
  if (connectionsChanged || bindingsChanged) sessionMcpDeduper.clear()
  if (change.source === 'session-bindings') return
  if (connectionsChanged) userConnectionsCache.clear()
  if (connectionsChanged || bindingsChanged) sessionMcpCache.clear()
})

export const readMcpSessionCache = (
  actorScope: string,
  sessionCacheKey: string,
): { connections?: McpConnection[]; session?: CachedSessionMcp } => ({
  connections: userConnectionsCache.get(actorScope),
  session: sessionMcpCache.get(sessionCacheKey),
})

export const readMcpSessionData = async (input: {
  actorScope: string
  sessionId: number
  sessionCacheKey: string
}): Promise<McpSessionReadResult> => {
  const snapshot = beginRead()
  const cachedConnections = userConnectionsCache.get(input.actorScope)
  const cachedSession = sessionMcpCache.get(input.sessionCacheKey)

  const connectionsPromise = cachedConnections
    ? Promise.resolve(cachedConnections)
    : userConnectionsDeduper.run(input.actorScope, async () => {
        const res = await mcpApi.listConnections({ mine: true })
        const list = res.data ?? []
        if (isReadCurrent(snapshot, ['connections'])) {
          userConnectionsCache.set(input.actorScope, list)
        }
        return list
      })

  const sessionPromise = cachedSession
    ? Promise.resolve(cachedSession)
    : sessionMcpDeduper.run(input.sessionCacheKey, async () => {
        const [bindRes, toolsRes] = await Promise.all([
          mcpApi.listBindings({ scopeType: 'session', scopeId: String(input.sessionId) }),
          mcpApi.listSessionTools(input.sessionId),
        ])
        const payload: CachedSessionMcp = {
          bindings: bindRes.data ?? [],
          tools: toolsRes.data ?? [],
        }
        if (isReadCurrent(snapshot)) {
          sessionMcpCache.set(input.sessionCacheKey, payload)
        }
        return payload
      })

  const [connections, session] = await Promise.all([connectionsPromise, sessionPromise])
  return { connections, session, current: isReadCurrent(snapshot) }
}

interface SessionBindingMergeInput {
  sessionCacheKey: string
  sessionId: number
  connectionId: number
  enabled: boolean
  bindingId?: number
}

const buildNextBindings = (
  cached: CachedSessionMcp,
  input: SessionBindingMergeInput,
): McpBinding[] =>
  cached.bindings.some((b) => b.connectionId === input.connectionId)
    ? cached.bindings.map((b) =>
        b.connectionId === input.connectionId
          ? { ...b, enabled: input.enabled, id: input.bindingId ?? b.id }
          : b,
      )
    : [
        ...cached.bindings,
        {
          id: input.bindingId ?? 0,
          connectionId: input.connectionId,
          scopeType: 'session' as const,
          scopeId: String(input.sessionId),
          enabled: input.enabled,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ]

/** 绑定写成功后立即就地更新缓存的绑定状态，保留旧工具清单（工具刷新另行合并）。 */
export const mergeCachedSessionBinding = (input: SessionBindingMergeInput): void => {
  const cached = sessionMcpCache.get(input.sessionCacheKey)
  if (!cached) return
  sessionMcpCache.set(input.sessionCacheKey, {
    bindings: buildNextBindings(cached, input),
    tools: cached.tools,
  })
}

export const mergeSessionBindingCache = (
  input: SessionBindingMergeInput & { tools: McpToolView[] },
): void => {
  const cached = sessionMcpCache.get(input.sessionCacheKey)
  if (!cached) return
  sessionMcpCache.set(input.sessionCacheKey, {
    bindings: buildNextBindings(cached, input),
    tools: input.tools,
  })
}

/** 绑定已成功但派生工具清单刷新失败：丢弃本会话缓存，交给下一次加载重拉。 */
export const dropSessionMcpCache = (sessionCacheKey: string): void => {
  sessionMcpCache.delete(sessionCacheKey)
}
