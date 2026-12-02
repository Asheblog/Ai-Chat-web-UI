/**
 * MCP 读缓存的跨面板失效信号。
 *
 * 设置页 Sys MCP 各 tab 与聊天输入区（useMcpSessionBindings）分别缓存同一批 MCP 数据。
 * 任一侧写入成功后广播变更域，另一侧据此清空对应缓存，避免 30s TTL 内命中旧值。
 *
 * 每个域另有单调递增的版本号，充当读请求的「在途代际」：读开始时记录版本，写入后版本
 * 变化即放弃回填缓存（也放弃落地到界面）。普通并发读仍由各缓存自己的 in-flight 去重器
 * 合并，本模块不改变这一点。
 */

export type McpCacheDomain = 'connections' | 'bindings'

/** 变更来源：写入方据此跳过自我失效（本端已就地更新自己的缓存）。 */
export type McpCacheChangeSource = 'settings-tabs' | 'session-bindings'

export interface McpCacheChange {
  domains: readonly McpCacheDomain[]
  source: McpCacheChangeSource
}

type McpCacheListener = (change: McpCacheChange) => void

const revisions: Record<McpCacheDomain, number> = {
  connections: 0,
  bindings: 0,
}

const listeners = new Set<McpCacheListener>()

/** 读取域版本：读请求开始与落地各取一次，不一致说明期间发生过写入。 */
export const readMcpCacheRevision = (domain: McpCacheDomain): number => revisions[domain]

export const subscribeMcpCacheChanges = (listener: McpCacheListener): (() => void) => {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

/** 仅推进版本：账号/环境重置等「清空缓存」场景也要让旧在途读失效。 */
export const advanceMcpCacheRevisions = (domains: readonly McpCacheDomain[]): void => {
  for (const domain of domains) {
    revisions[domain] += 1
  }
}

/** 写入成功后广播：先推进版本使旧在途读失效，再通知各缓存清理。 */
export const notifyMcpCacheChanged = (change: McpCacheChange): void => {
  advanceMcpCacheRevisions(change.domains)
  for (const listener of Array.from(listeners)) {
    try {
      listener(change)
    } catch {
      // 单个缓存清理失败不得阻断其他订阅者
    }
  }
}
