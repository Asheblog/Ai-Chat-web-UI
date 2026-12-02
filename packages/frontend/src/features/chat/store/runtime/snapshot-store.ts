import { registerAccountResetHandler } from '@/store/account-reset'
import { STREAM_SNAPSHOT_PERSIST_INTERVAL } from '../utils'
import type { StreamCompletionSnapshot } from '../types'
import {
  MAX_SNAPSHOT_ENTRIES,
  MAX_SNAPSHOT_ENTRY_BYTES,
  MAX_SNAPSHOT_TOTAL_BYTES,
  enforceSnapshotBounds,
  getSnapshotStorages,
  loadCompletionSnapshotsFromStorage,
  resolveCurrentSnapshotActorKey,
  sanitizeCompletionSnapshots,
  writeSnapshotsWithQuotaRecovery,
} from './snapshot-storage'

export { MAX_SNAPSHOT_ENTRIES, MAX_SNAPSHOT_ENTRY_BYTES, MAX_SNAPSHOT_TOTAL_BYTES }

let snapshotCache: StreamCompletionSnapshot[] = []
let snapshotCacheLoaded = false
let snapshotWriteTimer: ReturnType<typeof setTimeout> | null = null
let lastSnapshotPruneAt = 0
const SNAPSHOT_PRUNE_INTERVAL_MS = 30 * 1000

const mergeSnapshotText = (incoming: string | undefined, existing: string | undefined): string => {
  const nextText = typeof incoming === 'string' ? incoming : ''
  const prevText = typeof existing === 'string' ? existing : ''
  if (!nextText) return prevText
  if (!prevText) return nextText
  if (nextText === prevText) return prevText
  if (nextText.startsWith(prevText)) return nextText
  if (prevText.startsWith(nextText)) return prevText
  return nextText
}

const readCompletionSnapshots = (): StreamCompletionSnapshot[] => {
  if (typeof window === 'undefined') return []
  if (!snapshotCacheLoaded) {
    snapshotCache = loadCompletionSnapshotsFromStorage()
    snapshotCacheLoaded = true
    lastSnapshotPruneAt = Date.now()
  } else if (snapshotCache.length > 0 && Date.now() - lastSnapshotPruneAt >= SNAPSHOT_PRUNE_INTERVAL_MS) {
    snapshotCache = enforceSnapshotBounds(sanitizeCompletionSnapshots(snapshotCache as any[]))
    lastSnapshotPruneAt = Date.now()
  }
  return snapshotCache
}

const flushSnapshotWriteQueue = () => {
  if (typeof window === 'undefined') return
  const storages = getSnapshotStorages()
  snapshotCache = writeSnapshotsWithQuotaRecovery(storages[0], snapshotCache)
}

const scheduleSnapshotWrite = () => {
  if (snapshotWriteTimer != null) return
  snapshotWriteTimer = setTimeout(() => {
    snapshotWriteTimer = null
    flushSnapshotWriteQueue()
  }, STREAM_SNAPSHOT_PERSIST_INTERVAL)
}

const writeCompletionSnapshots = (records: StreamCompletionSnapshot[], immediate = false) => {
  if (typeof window === 'undefined') return
  snapshotCache = enforceSnapshotBounds(records)
  snapshotCacheLoaded = true
  lastSnapshotPruneAt = Date.now()
  if (immediate) {
    if (snapshotWriteTimer != null) {
      clearTimeout(snapshotWriteTimer)
      snapshotWriteTimer = null
    }
    flushSnapshotWriteQueue()
    return
  }
  scheduleSnapshotWrite()
}

export const resetSnapshotStoreCache = (): void => {
  if (snapshotWriteTimer != null) {
    clearTimeout(snapshotWriteTimer)
    snapshotWriteTimer = null
  }
  snapshotCache = []
  snapshotCacheLoaded = false
  lastSnapshotPruneAt = 0
}

registerAccountResetHandler(resetSnapshotStoreCache)

export const snapshotDebug = (...args: any[]) => {
  if (
    process.env.NODE_ENV === 'production' ||
    process.env.NEXT_PUBLIC_DEBUG_STREAM !== '1'
  ) {
    return
  }
  // eslint-disable-next-line no-console
  console.debug('[snapshot]', ...args)
}

export const persistCompletionSnapshot = (snapshot: StreamCompletionSnapshot) => {
  if (typeof window === 'undefined') return
  const actorKey = snapshot.actorKey || resolveCurrentSnapshotActorKey()
  const updatedAt =
    typeof snapshot.updatedAt === 'number' && Number.isFinite(snapshot.updatedAt)
      ? snapshot.updatedAt
      : Number.isFinite(snapshot.completedAt)
        ? snapshot.completedAt
        : Date.now()
  const normalizedSnapshot: StreamCompletionSnapshot = {
    ...snapshot,
    actorKey,
    updatedAt,
  }
  const entries = [...readCompletionSnapshots()]
  const index = entries.findIndex((item) => {
    if (item.actorKey !== actorKey || item.sessionId !== normalizedSnapshot.sessionId) return false
    if (normalizedSnapshot.messageId != null && item.messageId === normalizedSnapshot.messageId) {
      return true
    }
    if (
      normalizedSnapshot.messageId == null &&
      item.messageId == null &&
      normalizedSnapshot.clientMessageId &&
      item.clientMessageId
    ) {
      return item.clientMessageId === normalizedSnapshot.clientMessageId
    }
    return false
  })
  if (index === -1) {
    entries.push(normalizedSnapshot)
    snapshotDebug('persist:new', {
      sessionId: normalizedSnapshot.sessionId,
      messageId: normalizedSnapshot.messageId,
      clientMessageId: normalizedSnapshot.clientMessageId,
      streamStatus: normalizedSnapshot.streamStatus,
      reasoningStatus: normalizedSnapshot.reasoningStatus,
      toolEvents: normalizedSnapshot.toolEvents?.length ?? 0,
      reasoningPlayedLength: normalizedSnapshot.reasoningPlayedLength,
    })
  } else {
    const existing = entries[index]
    entries[index] = {
      ...existing,
      ...normalizedSnapshot,
      actorKey,
      updatedAt,
      content: mergeSnapshotText(normalizedSnapshot.content, existing.content),
      reasoning: mergeSnapshotText(normalizedSnapshot.reasoning, existing.reasoning),
      toolEvents: normalizedSnapshot.toolEvents ?? existing.toolEvents,
      reasoningStatus: normalizedSnapshot.reasoningStatus ?? existing.reasoningStatus,
      streamStatus: normalizedSnapshot.streamStatus ?? existing.streamStatus,
      stopReason: normalizedSnapshot.stopReason ?? existing.stopReason,
      finalAnswerGenerated: normalizedSnapshot.finalAnswerGenerated ?? existing.finalAnswerGenerated,
      toolLogCoverage: normalizedSnapshot.toolLogCoverage ?? existing.toolLogCoverage,
      metrics: normalizedSnapshot.metrics ?? existing.metrics,
      reasoningPlayedLength:
        typeof normalizedSnapshot.reasoningPlayedLength === 'number'
          ? normalizedSnapshot.reasoningPlayedLength
          : existing.reasoningPlayedLength,
    }
    snapshotDebug('persist:update', {
      sessionId: normalizedSnapshot.sessionId,
      messageId: normalizedSnapshot.messageId,
      clientMessageId: normalizedSnapshot.clientMessageId,
      streamStatus: entries[index].streamStatus,
      reasoningStatus: entries[index].reasoningStatus,
      toolEvents: entries[index].toolEvents?.length ?? 0,
      reasoningPlayedLength: entries[index].reasoningPlayedLength,
    })
  }
  const terminalSnapshot =
    normalizedSnapshot.streamStatus != null && normalizedSnapshot.streamStatus !== 'streaming'
  writeCompletionSnapshots(entries, terminalSnapshot)
}

export const removeCompletionSnapshot = (
  sessionId: number,
  opts: { messageId?: number | null; clientMessageId?: string | null },
) => {
  if (typeof window === 'undefined') return
  const actorKey = resolveCurrentSnapshotActorKey()
  const entries = readCompletionSnapshots()
  const filtered = entries.filter((item) => {
    if (item.actorKey !== actorKey || item.sessionId !== sessionId) return true
    if (opts.messageId != null && item.messageId === opts.messageId) {
      return false
    }
    if (
      opts.messageId == null &&
      item.messageId == null &&
      opts.clientMessageId &&
      item.clientMessageId === opts.clientMessageId
    ) {
      return false
    }
    return true
  })
  if (filtered.length !== entries.length) {
    writeCompletionSnapshots(filtered, true)
  }
}

export const removeSessionCompletionSnapshots = (sessionId: number) => {
  if (typeof window === 'undefined') return
  const actorKey = resolveCurrentSnapshotActorKey()
  const entries = readCompletionSnapshots()
  const filtered = entries.filter((item) => item.actorKey !== actorKey || item.sessionId !== sessionId)
  if (filtered.length !== entries.length) {
    writeCompletionSnapshots(filtered, true)
  }
}

export const getSessionCompletionSnapshots = (sessionId: number): StreamCompletionSnapshot[] => {
  if (typeof window === 'undefined') return []
  const actorKey = resolveCurrentSnapshotActorKey()
  return readCompletionSnapshots().filter(
    (item) => item.sessionId === sessionId && item.actorKey === actorKey,
  )
}
