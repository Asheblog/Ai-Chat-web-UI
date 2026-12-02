import type { MessageMeta, MessageStreamMetrics, ToolEvent } from '@/types'
import type { ToolLogCoverage } from '@aichat/shared/tool-operations'
import { useAuthStore } from '@/store/auth-store'
import { STREAM_SNAPSHOT_STORAGE_KEY, STREAM_SNAPSHOT_TTL_MS } from '../utils'
import type { StreamCompletionSnapshot } from '../types'

export const MAX_SNAPSHOT_ENTRIES = 20
export const MAX_SNAPSHOT_ENTRY_BYTES = 128 * 1024
export const MAX_SNAPSHOT_TOTAL_BYTES = 512 * 1024

export const resolveCurrentSnapshotActorKey = (): string => {
  try {
    const state = useAuthStore.getState()
    const userId = state?.user?.id
    if (typeof userId === 'number' && Number.isFinite(userId)) {
      return `user:${userId}`
    }
    const actor = state?.actor
    if (actor?.type === 'user' && typeof actor.id === 'number' && Number.isFinite(actor.id)) {
      return `user:${actor.id}`
    }
    if (actor?.type === 'anonymous') {
      if (typeof actor.identifier === 'string' && actor.identifier.trim()) {
        return actor.identifier.trim()
      }
      if (typeof actor.key === 'string' && actor.key.trim()) {
        return `anon:${actor.key.trim()}`
      }
    }
  } catch {
    // ignore uninitialized store in isolated unit tests
  }
  return 'anonymous'
}

export const getSnapshotStorages = (): Storage[] => {
  if (typeof window === 'undefined') return []
  const storages: Storage[] = []
  try {
    if (window.localStorage) storages.push(window.localStorage)
  } catch {
    // ignore
  }
  try {
    if (window.sessionStorage) storages.push(window.sessionStorage)
  } catch {
    // ignore
  }
  return storages
}

const snapshotOrderTime = (item: Pick<StreamCompletionSnapshot, 'updatedAt' | 'completedAt'>): number => {
  if (typeof item.updatedAt === 'number' && Number.isFinite(item.updatedAt)) {
    return item.updatedAt
  }
  return Number.isFinite(item.completedAt) ? item.completedAt : 0
}

export const isQuotaExceededError = (error: unknown): boolean => {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { name?: unknown; code?: unknown }
  return (
    candidate.name === 'QuotaExceededError' ||
    candidate.name === 'NS_ERROR_DOM_QUOTA_REACHED' ||
    candidate.code === 22 ||
    candidate.code === 1014
  )
}

const normalizeMetricNumber = (value: any): number | null => {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

const sanitizeSingleSnapshot = (item: any): StreamCompletionSnapshot | null => {
  if (!item || typeof item !== 'object') return null
  const actorKeyRaw = typeof item.actorKey === 'string' ? item.actorKey.trim() : ''
  if (!actorKeyRaw) return null
  const sessionId = Number(item.sessionId)
  if (!Number.isFinite(sessionId)) return null
  const completedAt = Number(item.completedAt)
  if (!Number.isFinite(completedAt)) return null
  const updatedAtRaw = Number(item.updatedAt)
  const updatedAt = Number.isFinite(updatedAtRaw) ? updatedAtRaw : completedAt
  const reasoningText = typeof item.reasoning === 'string' ? item.reasoning : ''
  const rawPlayed = Number(item.reasoningPlayedLength)
  const reasoningPlayedLength =
    Number.isFinite(rawPlayed) && rawPlayed > 0 ? Math.min(rawPlayed, reasoningText.length) : undefined
  const metricsRaw = item.metrics
  const metrics =
    metricsRaw && typeof metricsRaw === 'object'
      ? ({
          firstTokenLatencyMs: normalizeMetricNumber(metricsRaw.firstTokenLatencyMs),
          responseTimeMs: normalizeMetricNumber(metricsRaw.responseTimeMs),
          tokensPerSecond: normalizeMetricNumber(metricsRaw.tokensPerSecond),
          promptTokens: normalizeMetricNumber(metricsRaw.promptTokens),
          completionTokens: normalizeMetricNumber(metricsRaw.completionTokens),
          totalTokens: normalizeMetricNumber(metricsRaw.totalTokens),
        } satisfies MessageStreamMetrics)
      : null
  const hasMetricValue = metrics ? Object.values(metrics).some((value) => typeof value === 'number') : false
  const stopReasonRaw = item.stopReason
  const stopReason =
    stopReasonRaw === 'stop_tools' || stopReasonRaw === 'budget_exhausted' ? stopReasonRaw : undefined
  const finalAnswerGenerated =
    typeof item.finalAnswerGenerated === 'boolean' ? item.finalAnswerGenerated : undefined
  const toolLogCoverage =
    item.toolLogCoverage && typeof item.toolLogCoverage === 'object' && !Array.isArray(item.toolLogCoverage)
      ? (item.toolLogCoverage as ToolLogCoverage)
      : undefined
  return {
    actorKey: actorKeyRaw,
    sessionId,
    messageId:
      typeof item.messageId === 'number' && Number.isFinite(item.messageId) ? Number(item.messageId) : null,
    clientMessageId: typeof item.clientMessageId === 'string' ? item.clientMessageId : null,
    content: typeof item.content === 'string' ? item.content : '',
    reasoning: reasoningText,
    reasoningPlayedLength,
    usage:
      item.usage && typeof item.usage === 'object' ? (item.usage as StreamCompletionSnapshot['usage']) : undefined,
    toolEvents: Array.isArray(item.toolEvents) ? (item.toolEvents as ToolEvent[]) : undefined,
    stopReason,
    finalAnswerGenerated,
    toolLogCoverage,
    reasoningStatus:
      typeof item.reasoningStatus === 'string' ? (item.reasoningStatus as MessageMeta['reasoningStatus']) : undefined,
    streamStatus:
      typeof item.streamStatus === 'string' ? (item.streamStatus as MessageMeta['streamStatus']) : undefined,
    completedAt,
    updatedAt,
    metrics: hasMetricValue ? metrics : null,
  }
}

export const sanitizeCompletionSnapshots = (parsed: any[]): StreamCompletionSnapshot[] => {
  const now = Date.now()
  try {
    return parsed
      .map(sanitizeSingleSnapshot)
      .filter((item): item is StreamCompletionSnapshot =>
        Boolean(item && now - item.completedAt <= STREAM_SNAPSHOT_TTL_MS),
      )
  } catch {
    return []
  }
}

const trimOversizedEntry = (entry: StreamCompletionSnapshot): StreamCompletionSnapshot | null => {
  const measure = (value: StreamCompletionSnapshot) => {
    try {
      return JSON.stringify(value).length
    } catch {
      return Number.POSITIVE_INFINITY
    }
  }
  if (measure(entry) <= MAX_SNAPSHOT_ENTRY_BYTES) return entry
  const withoutTools: StreamCompletionSnapshot = { ...entry, toolEvents: undefined }
  if (measure(withoutTools) <= MAX_SNAPSHOT_ENTRY_BYTES) return withoutTools
  const maxChars = Math.max(0, Math.floor(MAX_SNAPSHOT_ENTRY_BYTES / 2))
  const truncated: StreamCompletionSnapshot = {
    ...withoutTools,
    content: withoutTools.content.slice(-maxChars),
    reasoning: withoutTools.reasoning.slice(-Math.floor(maxChars / 2)),
    reasoningPlayedLength: undefined,
  }
  return measure(truncated) <= MAX_SNAPSHOT_ENTRY_BYTES ? truncated : null
}

export const enforceSnapshotBounds = (records: StreamCompletionSnapshot[]): StreamCompletionSnapshot[] => {
  const now = Date.now()
  const fresh = records
    .filter((item) => item && now - item.completedAt <= STREAM_SNAPSHOT_TTL_MS)
    .map(trimOversizedEntry)
    .filter((item): item is StreamCompletionSnapshot => Boolean(item))

  // 仅保留最新 MAX_SNAPSHOT_ENTRIES 条（按 updatedAt 降序筛选）
  const newestFirst = [...fresh].sort((a, b) => snapshotOrderTime(b) - snapshotOrderTime(a))
  const bounded = newestFirst.slice(0, MAX_SNAPSHOT_ENTRIES)

  // 按总字节上限从最旧快照开始淘汰
  while (bounded.length > 0) {
    try {
      if (JSON.stringify(bounded).length <= MAX_SNAPSHOT_TOTAL_BYTES) {
        break
      }
    } catch {
      // fall through and drop oldest
    }
    bounded.pop()
  }

  return bounded
}

export const writeSnapshotsWithQuotaRecovery = (
  storage: Storage | undefined,
  records: StreamCompletionSnapshot[],
): StreamCompletionSnapshot[] => {
  const bounded = enforceSnapshotBounds(records)
  if (!storage) return bounded

  const working = [...bounded].sort((a, b) => snapshotOrderTime(a) - snapshotOrderTime(b))
  while (working.length > 0) {
    try {
      storage.setItem(STREAM_SNAPSHOT_STORAGE_KEY, JSON.stringify(working))
      return working
    } catch (error) {
      if (!isQuotaExceededError(error)) {
        return bounded
      }
      working.shift()
    }
  }

  try {
    storage.removeItem(STREAM_SNAPSHOT_STORAGE_KEY)
  } catch {
    // ignore
  }
  return []
}

export const loadCompletionSnapshotsFromStorage = (): StreamCompletionSnapshot[] => {
  if (typeof window === 'undefined') return []
  const storages = getSnapshotStorages()
  if (storages.length === 0) return []
  try {
    const targetStorage = storages[0] ?? null
    let parsed: any[] | null = null
    let sourceStorage: Storage | null = null
    for (const storage of storages) {
      const raw = storage.getItem(STREAM_SNAPSHOT_STORAGE_KEY)
      if (!raw) continue
      parsed = JSON.parse(raw)
      sourceStorage = storage
      break
    }
    if (!parsed || !Array.isArray(parsed)) return []
    const sanitized = enforceSnapshotBounds(sanitizeCompletionSnapshots(parsed))
    if (sanitized.length !== parsed.length && sourceStorage) {
      try {
        sourceStorage.setItem(STREAM_SNAPSHOT_STORAGE_KEY, JSON.stringify(sanitized))
      } catch {
        // ignore
      }
    }
    if (targetStorage && sourceStorage && targetStorage !== sourceStorage) {
      try {
        targetStorage.setItem(STREAM_SNAPSHOT_STORAGE_KEY, JSON.stringify(sanitized))
      } catch {
        // ignore
      }
    }
    return sanitized
  } catch {
    return []
  }
}
