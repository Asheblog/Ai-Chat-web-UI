import {
  createSessionByModelId,
  deleteSession as deleteSessionApi,
  deleteSessions as deleteSessionsApi,
  getSessions,
  updateSession as updateSessionApi,
  updateSessionModel as updateSessionModelApi,
} from '@/features/chat/api'
import { cancelStream, cancelAgentStream } from '@/features/chat/api/streaming'
import type { ChatSession } from '@/types'
import type { ModelItem } from '@/store/models-store'
import type { SessionSlice } from '../types'
import type { ChatSliceCreator } from '../types'
import { createInitialShareSelection, messageKey } from '../utils'
import {
  clearSessionBrowserStorage,
  pruneSessionsFromChatState,
} from '../utils/session-memory'
import { removeSessionCompletionSnapshots } from '../runtime/snapshot-store'

const sortSessions = (sessions: ChatSession[]) => {
  return [...sessions].sort((a, b) => {
    const pa = a.pinnedAt ? new Date(a.pinnedAt).getTime() : 0
    const pb = b.pinnedAt ? new Date(b.pinnedAt).getTime() : 0
    if (pa !== pb) return pb - pa
    const ca = new Date(a.createdAt).getTime() || 0
    const cb = new Date(b.createdAt).getTime() || 0
    return cb - ca
  })
}

export const createSessionSlice: ChatSliceCreator<SessionSlice & {
  currentSession: ChatSession | null
  sessions: ChatSession[]
  isSessionsLoading: boolean
  error: string | null
}> = (set, get, runtime) => {
  let fetchSessionsInFlight: Promise<void> | null = null
  let fetchSessionsEpoch = -1

  const collectProtectedSessions = (
    state: {
      currentSession: ChatSession | null
      activeStreamSessionId: number | null
      streamingSessions?: Record<number, number>
    },
    extraId?: number,
  ): Set<number> => {
    const protectedIds = new Set<number>()
    if (typeof extraId === 'number' && Number.isFinite(extraId)) protectedIds.add(extraId)
    if (state.currentSession?.id != null) protectedIds.add(state.currentSession.id)
    if (state.activeStreamSessionId != null) protectedIds.add(state.activeStreamSessionId)
    for (const [sidKey, count] of Object.entries(state.streamingSessions || {})) {
      const sid = Number(sidKey)
      if (Number.isFinite(sid) && count > 0) protectedIds.add(sid)
    }
    for (const stream of runtime.activeStreams.values()) {
      if (Number.isFinite(stream.sessionId)) protectedIds.add(stream.sessionId)
    }
    return protectedIds
  }

  const resumeStreamingMessagesForSession = (sessionId: number) => {
    const state = get()
    state.messageMetas
      .filter(
        (meta) =>
          meta.sessionId === sessionId &&
          meta.role === 'assistant' &&
          meta.streamStatus === 'streaming' &&
          typeof meta.id === 'number',
      )
      .forEach((meta) => {
        runtime.startMessageProgressWatcher(sessionId, Number(meta.id))
      })
    runtime.recomputeStreamingState()
  }

  return {
  currentSession: null,
  sessions: [],
  isSessionsLoading: false,
  error: null,

  fetchSessions: async () => {
    const epochAtStart = runtime.getResetEpoch()
    if (fetchSessionsInFlight && fetchSessionsEpoch === epochAtStart) return fetchSessionsInFlight
    set({ isSessionsLoading: true, error: null })
    fetchSessionsEpoch = epochAtStart
    let task: Promise<void> | null = null
    task = (async () => {
      try {
        const response = await getSessions()
        if (epochAtStart !== runtime.getResetEpoch()) return
        set({
          sessions: sortSessions(response.data || []),
          isSessionsLoading: false,
        })
        get().fetchSessionsUsage().catch(() => {})
      } catch (error: any) {
        if (epochAtStart !== runtime.getResetEpoch()) return
        set({
          error: error?.response?.data?.error || error?.message || '获取会话列表失败',
          isSessionsLoading: false,
        })
      } finally {
        if (fetchSessionsInFlight === task) {
          fetchSessionsInFlight = null
        }
      }
    })()
    fetchSessionsInFlight = task
    return task
  },

  createSession: async (modelId, title, connectionId, rawId, systemPrompt, options) => {
    runtime.stopAllMessagePollers()
    set({ isSessionsLoading: true, error: null })
    try {
      const selectedEffort = options?.reasoningEffort
      const response = await createSessionByModelId(
        modelId,
        title,
        connectionId,
        rawId,
        systemPrompt ?? undefined,
        undefined,
        { reasoningEffort: selectedEffort === 'unset' ? undefined : selectedEffort },
      )
      const newSession = response.data as ChatSession
      runtime.touchSessionLru(newSession.id)
      set((state) => {
        const nextHydrated = { ...state.messagesHydrated, [newSession.id]: true }
        const nextPaging = {
          ...state.messagePaginationBySession,
          [newSession.id]: {
            oldestLoadedPage: 1,
            newestLoadedPage: 1,
            totalPages: 1,
            limit: 20,
            hasOlder: false,
            isLoadingOlder: false,
          },
        }
        const evictIds = runtime.collectEvictableSessions(
          nextHydrated,
          collectProtectedSessions(state, newSession.id),
        )
        const pruned =
          evictIds.length > 0
            ? pruneSessionsFromChatState(
                {
                  ...state,
                  messagesHydrated: nextHydrated,
                  messagePaginationBySession: nextPaging,
                },
                evictIds,
                { removeImages: false, removeUsageTotals: false },
              )
            : {}
        return {
          sessions: sortSessions([newSession, ...state.sessions]),
          currentSession: newSession,
          messagesHydrated: nextHydrated,
          messagePaginationBySession: nextPaging,
          ...pruned,
          isMessagesLoading: false,
          isSessionsLoading: false,
          isStreaming: false,
          shareSelection: createInitialShareSelection(),
        }
      })
      return newSession
    } catch (error: any) {
      set({
        error: error?.response?.data?.error || error?.message || '创建会话失败',
        isSessionsLoading: false,
      })
      return null
    }
  },

  selectSession: (sessionId: number) => {
    runtime.stopAllMessagePollers()
    const snapshot = get()
    const { sessions, messagesHydrated } = snapshot
    const session = sessions.find((s) => s.id === sessionId)
    if (!session) return
    const alreadyCurrent = snapshot.currentSession?.id === sessionId
    const alreadyHydrated = messagesHydrated[sessionId] === true
    const hasSessionMessages = snapshot.messageMetas.some((meta) => meta.sessionId === sessionId)
    const cachedTotals = snapshot.sessionUsageTotalsMap[sessionId] ?? null

    if (alreadyCurrent && alreadyHydrated) {
      runtime.touchSessionLru(sessionId)
      set(() => ({
        currentSession: session,
        isStreaming: snapshot.activeStreamSessionId === session.id,
        usageTotals: cachedTotals ?? snapshot.usageTotals,
      }))
      resumeStreamingMessagesForSession(sessionId)
      return
    }

    const shouldFetchMessages = !alreadyHydrated || !hasSessionMessages

    set((state) => ({
      currentSession: session,
      usageCurrent: null,
      usageLastRound: null,
      usageTotals: cachedTotals,
      isMessagesLoading: shouldFetchMessages,
      isStreaming: state.activeStreamSessionId === session.id,
      shareSelection: createInitialShareSelection(),
    }))

    if (shouldFetchMessages) {
      get().fetchMessages(sessionId)
    } else {
      runtime.touchSessionLru(sessionId)
      resumeStreamingMessagesForSession(sessionId)
    }
  },

  deleteSession: async (sessionId: number) => {
    try {
      // Cancel any active streams for this session before deleting
      const activeSessionStreams = Array.from(runtime.activeStreams.values()).filter(
        (stream) => stream.sessionId === sessionId,
      )
      for (const stream of activeSessionStreams) {
        stream.stopRequested = true
        // Cancel backend stream
        if (stream.clientMessageId || stream.assistantId) {
          cancelAgentStream(sessionId, {
            clientMessageId: stream.clientMessageId ?? stream.assistantClientMessageId ?? undefined,
            messageId: typeof stream.assistantId === 'number' ? stream.assistantId : undefined,
          }).catch(() => {})
        }
        // Cancel local fetch
        try {
          cancelStream(stream.streamKey)
        } catch {
          // ignore
        }
        runtime.clearActiveStream(stream)
      }

      await deleteSessionApi(sessionId)
      runtime.removeSessionLru(sessionId)
      clearSessionBrowserStorage(sessionId)
      removeSessionCompletionSnapshots(sessionId)
      set((state) => {
        const newSessions = state.sessions.filter((s) => s.id !== sessionId)
        const isCurrent = state.currentSession?.id === sessionId
        const pruned = pruneSessionsFromChatState(state, [sessionId], {
          removeImages: true,
          removeUsageTotals: true,
        })
        return {
          sessions: newSessions,
          currentSession: isCurrent ? null : state.currentSession,
          ...pruned,
          ...(isCurrent
            ? {
                usageCurrent: null,
                usageLastRound: null,
                usageTotals: null,
                isMessagesLoading: false,
                isStreaming: false,
                activeStreamSessionId: null,
              }
            : {}),
          shareSelection:
            state.shareSelection.sessionId === sessionId
              ? createInitialShareSelection()
              : state.shareSelection,
        }
      })
      runtime.recomputeStreamingState()
      // 删除后重新拉取会话列表，补位后端分页空缺
      get().fetchSessions().catch(() => {})
    } catch (error: any) {
      set({
        error: error?.response?.data?.error || error?.message || '删除会话失败',
      })
    }
  },

  updateSessionTitle: async (sessionId: number, title: string) => {
    try {
      await updateSessionApi(sessionId, { title })
      set((state) => ({
        sessions: state.sessions.map((session) =>
          session.id === sessionId ? { ...session, title } : session,
        ),
        currentSession:
          state.currentSession?.id === sessionId
            ? { ...state.currentSession, title }
            : state.currentSession,
      }))
    } catch (error: any) {
      set({
        error: error?.response?.data?.error || error?.message || '更新会话标题失败',
      })
    }
  },

  switchSessionModel: async (sessionId: number, model: ModelItem) => {
    try {
      const resp = await updateSessionModelApi(sessionId, {
        modelId: model.id,
        connectionId: model.connectionId,
        rawId: model.rawId || model.id,
      })
      const updated = resp.data
      set((state) => ({
        sessions: state.sessions.map((s) =>
          s.id === sessionId
            ? {
                ...s,
                connectionId: updated.connectionId,
                modelRawId: updated.modelRawId,
                modelLabel: updated.modelLabel || model.id,
              }
            : s,
        ),
        currentSession:
          state.currentSession?.id === sessionId
            ? {
                ...(state.currentSession as ChatSession),
                connectionId: updated.connectionId,
                modelRawId: updated.modelRawId,
                modelLabel: updated.modelLabel || model.id,
              }
            : state.currentSession,
      }))
    } catch (error: any) {
      set({ error: error?.response?.data?.error || error?.message || '切换模型失败' })
    }
  },

  updateSessionPrefs: async (sessionId, prefs) => {
    try {
      await updateSessionApi(sessionId, prefs as any)
      set((state) => ({
        sessions: state.sessions.map((s) => (s.id === sessionId ? { ...s, ...prefs } : s)),
        currentSession:
          state.currentSession?.id === sessionId
            ? { ...(state.currentSession as ChatSession), ...prefs }
            : state.currentSession,
      }))
      return true
    } catch (error: any) {
      set({ error: error?.response?.data?.error || error?.message || '更新会话偏好失败' })
      return false
    }
  },

  toggleSessionPin: async (sessionId, pinned) => {
    try {
      const resp = await updateSessionApi(sessionId, { pinned })
      const updatedSession = (resp?.data as ChatSession | undefined) || undefined
      const nextPinnedAt =
        Object.prototype.hasOwnProperty.call(resp || {}, 'data') && updatedSession
          ? updatedSession.pinnedAt ?? null
          : pinned
            ? new Date().toISOString()
            : null

      set((state) => {
        const sessions = sortSessions(
          state.sessions.map((s) =>
            s.id === sessionId ? { ...s, pinnedAt: nextPinnedAt } : s,
          ),
        )
        const currentSession =
          state.currentSession?.id === sessionId
            ? { ...(state.currentSession as ChatSession), pinnedAt: nextPinnedAt }
            : state.currentSession

        return { sessions, currentSession }
      })
      return true
    } catch (error: any) {
      set({ error: error?.response?.data?.error || error?.message || '更新会话置顶状态失败' })
      return false
    }
  },

  clearSessions: async (excludePinned) => {
    try {
      const currentSessionId = get().currentSession?.id
      const previousIds = new Set(get().sessions.map((s) => s.id))
      const resp = await deleteSessionsApi(excludePinned)
      const { deletedCount = 0, failedCount = 0 } = resp?.data ?? {}

      await get().fetchSessions()

      const state = get()
      const remainingIds = new Set(state.sessions.map((s) => s.id))
      const removedIds = Array.from(previousIds).filter((id) => !remainingIds.has(id))
      for (const sid of removedIds) {
        runtime.removeSessionLru(sid)
        clearSessionBrowserStorage(sid)
        removeSessionCompletionSnapshots(sid)
      }
      if (removedIds.length > 0) {
        set((curr) => ({
          ...pruneSessionsFromChatState(curr, removedIds, {
            removeImages: true,
            removeUsageTotals: true,
          }),
          ...(currentSessionId && !remainingIds.has(currentSessionId)
            ? { currentSession: null, usageCurrent: null, usageLastRound: null, usageTotals: null }
            : {}),
        }))
      } else if (currentSessionId && !remainingIds.has(currentSessionId)) {
        set({ currentSession: null })
      }

      return { deletedCount, failedCount }
    } catch (error: any) {
      set({ error: error?.response?.data?.error || error?.message || '清空会话失败' })
      return null
    }
  },

  clearCurrentSession: () => {
    runtime.stopAllMessagePollers()
    set({
      currentSession: null,
      usageCurrent: null,
      usageLastRound: null,
      usageTotals: null,
      isStreaming: false,
      activeStreamSessionId: null,
      shareSelection: createInitialShareSelection(),
      isMessagesLoading: false,
    })
  },
  }
}
