import type {
  ChatStoreGetState,
  ChatStoreRuntime,
  ChatStoreSetState,
} from './types'

import {
  getSessionCompletionSnapshots,
  persistCompletionSnapshot,
  removeCompletionSnapshot,
  snapshotDebug,
} from './runtime/snapshot-store'
import { createStreamStateRuntime } from './runtime/stream-state'
import { createProgressWatcherRuntime } from './runtime/progress-watcher'
import { createSnapshotPersistRuntime } from './runtime/snapshot-persist'
import { createBufferedSnapshotApplier } from './runtime/buffered-snapshots'
import { createServerMessageApplier } from './runtime/server-message'
import { createMetaStatusUpdater } from './runtime/meta-status'
import { createStreamBufferRuntime } from './runtime/stream-buffer'
import { MAX_HYDRATED_SESSIONS } from './utils/session-memory'

export const createChatStoreRuntime = (
  set: ChatStoreSetState,
  get: ChatStoreGetState,
): ChatStoreRuntime => {
  const streamState = createStreamStateRuntime(set, get)
  const {
    activeStreams,
    registerActiveStream,
    unregisterActiveStream,
    findStreamByAssistantId,
    findStreamByClientMessageId,
    recomputeStreamingState,
    streamingFlagUpdate,
  } = streamState

  const { persistSnapshotForStream } = createSnapshotPersistRuntime(get)
  const { applyBufferedSnapshots } = createBufferedSnapshotApplier(set, get)
  const { applyServerMessageSnapshot } = createServerMessageApplier(set, get)

  const progressWatcher = createProgressWatcherRuntime({
    get,
    findStreamByAssistantId,
    applyServerMessageSnapshot,
  })
  const {
    streamingPollers,
    stopMessagePoller,
    stopAllMessagePollers,
    startMessageProgressWatcher,
  } = progressWatcher

  const { updateMetaStreamStatus } = createMetaStatusUpdater(set, stopMessagePoller)
  const { flushStreamBuffer, scheduleFlush, clearActiveStream } = createStreamBufferRuntime({
    set,
    unregisterActiveStream,
    persistSnapshotForStream,
  })

  let sessionAccessOrder: number[] = []
  let messagesAbortController: AbortController | null = null
  let resetEpoch = 0

  const touchSessionLru = (sessionId: number) => {
    if (!Number.isFinite(sessionId)) return
    sessionAccessOrder = sessionAccessOrder.filter((id) => id !== sessionId)
    sessionAccessOrder.push(sessionId)
  }

  const removeSessionLru = (sessionId: number) => {
    sessionAccessOrder = sessionAccessOrder.filter((id) => id !== sessionId)
  }

  const resetSessionLru = () => {
    sessionAccessOrder = []
  }

  const collectEvictableSessions = (
    hydrated: Record<number, boolean>,
    protectedSessionIds: Set<number>,
    maxSessions: number = MAX_HYDRATED_SESSIONS,
  ): number[] => {
    const hydratedIds = Object.keys(hydrated)
      .filter((key) => hydrated[Number(key)] === true)
      .map((key) => Number(key))
      .filter((id) => Number.isFinite(id))
    if (hydratedIds.length <= maxSessions) return []

    const hydratedSet = new Set(hydratedIds)
    const tracked = sessionAccessOrder.filter((id) => hydratedSet.has(id))
    const trackedSet = new Set(tracked)
    const untracked = hydratedIds.filter((id) => !trackedSet.has(id))
    const ordered = [...untracked, ...tracked]

    const evictIds: number[] = []
    while (ordered.length > maxSessions) {
      const candidateIndex = ordered.findIndex((id) => !protectedSessionIds.has(id))
      if (candidateIndex === -1) break
      const [evictedId] = ordered.splice(candidateIndex, 1)
      evictIds.push(evictedId)
    }
    if (evictIds.length > 0) {
      const evictedSet = new Set(evictIds)
      sessionAccessOrder = ordered.filter((id) => !evictedSet.has(id))
    }
    return evictIds
  }

  const beginMessagesFetchAbortController = () => {
    if (messagesAbortController) {
      messagesAbortController.abort()
    }
    messagesAbortController = new AbortController()
    return messagesAbortController
  }

  const abortPendingMessagesFetch = () => {
    if (messagesAbortController) {
      messagesAbortController.abort()
      messagesAbortController = null
    }
  }

  return {
    activeStreams,
    streamingPollers,
    registerActiveStream,
    unregisterActiveStream,
    findStreamByAssistantId,
    findStreamByClientMessageId,
    stopMessagePoller,
    stopAllMessagePollers,
    persistSnapshotForStream,
    persistCompletionRecord: persistCompletionSnapshot,
    recomputeStreamingState,
    streamingFlagUpdate,
    applyBufferedSnapshots,
    applyServerMessageSnapshot,
    updateMetaStreamStatus,
    startMessageProgressWatcher,
    flushStreamBuffer,
    scheduleFlush,
    clearActiveStream,
    removeCompletionSnapshot,
    getSessionCompletionSnapshots,
    snapshotDebug,
    touchSessionLru,
    removeSessionLru,
    resetSessionLru,
    collectEvictableSessions,
    beginMessagesFetchAbortController,
    abortPendingMessagesFetch,
    getResetEpoch: () => resetEpoch,
    bumpResetEpoch: () => {
      resetEpoch += 1
      return resetEpoch
    },
  }
}
