import { getMessageByClientId, getMessages, getSessionArtifacts, updateUserMessage } from '@/features/chat/api'
import type { Message } from '@/types'
import type { MessageSlice } from '../types'
import type { ChatSliceCreator, MessageId } from '../types'
import {
  buildRenderCacheEntry,
  buildVariantSelections,
  createBody,
  createMeta,
  findSessionById,
  mergeImages,
  messageKey,
  shouldEnablePythonToolForSession,
  shouldEnableWebSearchForSession,
} from '../utils'
import { resolveOutcomeFields } from '../utils/outcome-fields'
import {
  enforceRenderCacheLimit,
  pruneSessionsFromChatState,
  upsertBoundedImageCache,
} from '../utils/session-memory'

// 切换会话优先保证首屏响应，默认仅拉取较小分页，历史消息按需上滑加载。
const DEFAULT_MESSAGE_PAGE_LIMIT = 20

export const createMessageSlice: ChatSliceCreator<
  MessageSlice & {
    messageMetas: import('@/types').MessageMeta[]
    messageBodies: Record<string, import('@/types').MessageBody>
    messageRenderCache: Record<string, import('@/types').MessageRenderCacheEntry>
    messageMetrics: Record<string, import('@/types').MessageStreamMetrics>
    messageImageCache: Record<string, string[]>
    messagesHydrated: Record<number, boolean>
    messagePaginationBySession: Record<
      number,
      {
        oldestLoadedPage: number
        newestLoadedPage: number
        totalPages: number
        limit: number
        hasOlder: boolean
        isLoadingOlder: boolean
      }
    >
    isMessagesLoading: boolean
    toolEvents: import('@/types').ToolEvent[]
    assistantVariantSelections: Record<string, MessageId>
  }
> = (set, get, runtime) => ({
  messageMetas: [],
  messageBodies: {},
  messageRenderCache: {},
  messageMetrics: {},
  messageImageCache: {},
  messagesHydrated: {},
  messagePaginationBySession: {},
  isMessagesLoading: false,
  toolEvents: [],
  assistantVariantSelections: {},

  fetchMessages: async (sessionId: number, options) => {
    const mode = options?.mode ?? 'replace'
    const isPrependMode = mode === 'prepend'
    const requestedPage = options?.page ?? 'latest'
    let effectivePage: number | 'latest' = requestedPage
    const limit = Number.isFinite(options?.limit) ? Number(options?.limit) : DEFAULT_MESSAGE_PAGE_LIMIT

    if (isPrependMode) {
      const paging = get().messagePaginationBySession[sessionId]
      if (!paging || paging.isLoadingOlder || !paging.hasOlder) return
      const nextPage = typeof requestedPage === 'number' ? requestedPage : paging.oldestLoadedPage - 1
      if (!Number.isFinite(nextPage) || nextPage < 1) {
        set((state) => ({
          messagePaginationBySession: {
            ...state.messagePaginationBySession,
            [sessionId]: {
              ...paging,
              hasOlder: false,
              isLoadingOlder: false,
            },
          },
        }))
        return
      }
      effectivePage = nextPage
    }

    // 取消之前的消息加载请求
    const epochAtStart = runtime.getResetEpoch()
    const currentController = runtime.beginMessagesFetchAbortController()

    set((state) => ({
      isMessagesLoading: isPrependMode ? state.isMessagesLoading : true,
      error: null,
      messagePaginationBySession: {
        ...state.messagePaginationBySession,
        ...(isPrependMode
          ? {
              [sessionId]: {
                ...(state.messagePaginationBySession[sessionId] || {
                  oldestLoadedPage: 1,
                  newestLoadedPage: 1,
                  totalPages: 1,
                  limit,
                  hasOlder: false,
                }),
                isLoadingOlder: true,
              },
            }
          : {}),
      },
    }))
    try {
      const response = await getMessages(sessionId, currentController.signal, {
        page: effectivePage,
        limit,
      })

      // 如果请求被取消或账号已重置，直接返回
      if (currentController.signal.aborted || epochAtStart !== runtime.getResetEpoch()) {
        return
      }

      const cache = get().messageImageCache
      const rawMessages = Array.isArray(response.data) ? response.data : []
      const artifactsPromise = getSessionArtifacts(
        sessionId,
        undefined,
        currentController.signal,
      ).catch(() => [])

      const normalized = rawMessages.map((msg) => {
        const merged = mergeImages(msg, cache)
        return merged
      })

      const imageEntries: Array<[string, string[]]> = []
      normalized.forEach((msg) => {
        if (msg.clientMessageId && msg.images && msg.images.length > 0) {
          imageEntries.push([msg.clientMessageId, msg.images])
        }
      })
      const nextCache = upsertBoundedImageCache(cache, imageEntries)

      const pagination = response.pagination
      const resolvedPageRaw =
        typeof pagination?.page === 'number'
          ? pagination.page
          : typeof effectivePage === 'number'
            ? effectivePage
            : 1
      const resolvedPage = Math.max(1, Math.floor(resolvedPageRaw))
      const totalPagesRaw = typeof pagination?.totalPages === 'number' ? pagination.totalPages : resolvedPage
      const totalPages = Math.max(1, Math.floor(totalPagesRaw))
      const resolvedLimitRaw = typeof pagination?.limit === 'number' ? pagination.limit : limit
      const resolvedLimit = Math.max(1, Math.floor(resolvedLimitRaw))

      set((state) => {
        // 二次验证：如果当前会话已经切换，丢弃过期数据
        if (state.currentSession?.id !== sessionId) {
          const existingPaging = state.messagePaginationBySession[sessionId]
          return {
            isMessagesLoading: false,
            messagePaginationBySession: {
              ...state.messagePaginationBySession,
              ...(existingPaging
                ? {
                    [sessionId]: {
                      ...existingPaging,
                      isLoadingOlder: false,
                    },
                  }
                : {}),
            },
          }
        }

        const existingSessionMetas = state.messageMetas.filter((meta) => meta.sessionId === sessionId)
        const metaByStableKey = new Map(existingSessionMetas.map((meta) => [meta.stableKey, meta]))
        const bodyEntryByStableKey = new Map<string, { key: string; body: import('@/types').MessageBody }>()
        const sessionBodyKeys = new Set<string>()
        const prevSessionKeys = existingSessionMetas.map((meta) => messageKey(meta.id))
        const sessionMetricsEntries: Array<[string, import('@/types').MessageStreamMetrics]> = []
        existingSessionMetas.forEach((meta) => {
          const key = messageKey(meta.id)
          sessionBodyKeys.add(key)
          const body = state.messageBodies[key]
          if (body) {
            bodyEntryByStableKey.set(meta.stableKey, { key, body })
          }
        })

        const nextSessionMetas: import('@/types').MessageMeta[] = []
        const nextSessionBodyEntries: Array<[string, import('@/types').MessageBody]> = []

        normalized.forEach((msg) => {
          const serverMeta = createMeta(msg)
          const stableKey = serverMeta.stableKey
          const existing = metaByStableKey.get(stableKey)
          const mergedMeta = existing
            ? {
                ...existing,
                ...serverMeta,
                // 保留本地终态（done/cancelled/error），防止服务器返回的 'streaming' 覆盖
                streamStatus:
                  existing.streamStatus &&
                  existing.streamStatus !== 'streaming' &&
                  existing.streamStatus !== 'pending'
                    ? existing.streamStatus
                    : serverMeta.streamStatus,
                isPlaceholder: false,
                pendingSync: false,
              }
            : serverMeta
          nextSessionMetas.push(mergedMeta)
          metaByStableKey.delete(stableKey)

          const body = createBody(msg, stableKey)
          const existingBodyEntry = bodyEntryByStableKey.get(stableKey)
          if (existingBodyEntry) {
            const prevBody = existingBodyEntry.body
            if ((body.content == null || body.content.length === 0) && prevBody.content) {
              body.content = prevBody.content
              body.version = prevBody.version
            }
            if ((body.reasoning == null || body.reasoning.length === 0) && prevBody.reasoning) {
              body.reasoning = prevBody.reasoning
              body.reasoningVersion = prevBody.reasoningVersion
            }
            if ((!body.toolEvents || body.toolEvents.length === 0) && prevBody.toolEvents?.length) {
              body.toolEvents = prevBody.toolEvents
            }
            if ((!body.generatedImages || body.generatedImages.length === 0) && prevBody.generatedImages?.length) {
              body.generatedImages = prevBody.generatedImages
            }
            if (!body.richPayload && prevBody.richPayload) {
              body.richPayload = prevBody.richPayload
            }
            // 服务端历史缺少终态/覆盖字段时保留已知值，缺失不等于“完整/未生成”
            const mergedOutcome = resolveOutcomeFields(body, prevBody)
            body.stopReason = mergedOutcome.stopReason
            body.finalAnswerGenerated = mergedOutcome.finalAnswerGenerated
            body.toolLogCoverage = mergedOutcome.toolLogCoverage
          }
          nextSessionBodyEntries.push([messageKey(body.id), body])
          if (msg.role === 'assistant' && msg.metrics) {
            sessionMetricsEntries.push([messageKey(body.id), msg.metrics])
          }
        })

        metaByStableKey.forEach((meta) => {
          nextSessionMetas.push(meta)
          const existingBodyKey = Array.from(sessionBodyKeys).find(
            (key) => state.messageBodies[key]?.stableKey === meta.stableKey,
          )
          if (existingBodyKey) {
            nextSessionBodyEntries.push([existingBodyKey, state.messageBodies[existingBodyKey]])
            sessionBodyKeys.delete(existingBodyKey)
          }
        })

        nextSessionMetas.sort((a, b) => {
          const aTime = new Date(a.createdAt).getTime()
          const bTime = new Date(b.createdAt).getTime()
          if (aTime !== bTime) return aTime - bTime
          return messageKey(a.id).localeCompare(messageKey(b.id))
        })

        const otherMetas = state.messageMetas.filter((meta) => meta.sessionId !== sessionId)
        const nextMetas = [...otherMetas, ...nextSessionMetas]

        const nextBodies = { ...state.messageBodies }
        sessionBodyKeys.forEach((key) => {
          delete nextBodies[key]
        })
        nextSessionBodyEntries.forEach(([key, body]) => {
          nextBodies[key] = body
        })

        const nextRenderCache = { ...state.messageRenderCache }
        Array.from(sessionBodyKeys).forEach((key) => {
          delete nextRenderCache[key]
        })
        const nextMetrics = { ...(state.messageMetrics || {}) }
        prevSessionKeys.forEach((key) => {
          delete nextMetrics[key]
        })
        sessionMetricsEntries.forEach(([key, metrics]) => {
          nextMetrics[key] = metrics
        })

        const previousPaging = state.messagePaginationBySession[sessionId]
        const oldestLoadedPage =
          previousPaging && isPrependMode
            ? Math.min(previousPaging.oldestLoadedPage, resolvedPage)
            : resolvedPage
        const newestLoadedPage =
          previousPaging && isPrependMode
            ? Math.max(previousPaging.newestLoadedPage, resolvedPage)
            : resolvedPage
        const hasOlder = oldestLoadedPage > 1
        const nextPaging = {
          oldestLoadedPage,
          newestLoadedPage,
          totalPages,
          limit: resolvedLimit,
          hasOlder,
          isLoadingOlder: false,
        }

        runtime.touchSessionLru(sessionId)
        const nextHydrated = { ...state.messagesHydrated, [sessionId]: true }
        const nextPagingBySession = {
          ...state.messagePaginationBySession,
          [sessionId]: nextPaging,
        }
        const nextVariantSelections = buildVariantSelections(nextMetas)
        const nextToolEvents = state.toolEvents.filter((event) => event.sessionId !== sessionId)

        const protectedIds = new Set<number>([sessionId])
        if (state.currentSession?.id != null) protectedIds.add(state.currentSession.id)
        if (state.activeStreamSessionId != null) protectedIds.add(state.activeStreamSessionId)
        for (const [sidKey, count] of Object.entries(state.streamingSessions || {})) {
          const sid = Number(sidKey)
          if (Number.isFinite(sid) && count > 0) protectedIds.add(sid)
        }
        for (const stream of runtime.activeStreams.values()) {
          if (Number.isFinite(stream.sessionId)) protectedIds.add(stream.sessionId)
        }

        const evictIds = runtime.collectEvictableSessions(nextHydrated, protectedIds)
        const baseUpdate = {
          messageMetas: nextMetas,
          assistantVariantSelections: nextVariantSelections,
          messageBodies: nextBodies,
          messageRenderCache: nextRenderCache,
          messageMetrics: nextMetrics,
          messageImageCache: nextCache,
          messagesHydrated: nextHydrated,
          isMessagesLoading: false,
          messagePaginationBySession: nextPagingBySession,
          toolEvents: nextToolEvents,
        }
        if (evictIds.length === 0) {
          return baseUpdate
        }
        return {
          ...baseUpdate,
          ...pruneSessionsFromChatState(
            {
              ...baseUpdate,
              sessionUsageTotalsMap: state.sessionUsageTotalsMap,
            },
            evictIds,
            { removeImages: false, removeUsageTotals: false },
          ),
        }
      })
      normalized.forEach((msg) => {
        if (
          msg.role === 'assistant' &&
          msg.streamStatus === 'streaming' &&
          typeof msg.id === 'number'
        ) {
          runtime.startMessageProgressWatcher(sessionId, Number(msg.id))
        }
      })
      if (normalized.some((msg) => msg.streamStatus === 'streaming')) {
        set((state) => ({
          isStreaming: state.currentSession?.id === sessionId,
          activeStreamSessionId: sessionId,
        }))
      } else {
        set((state) =>
          state.activeStreamSessionId === sessionId
            ? { activeStreamSessionId: null, isStreaming: state.currentSession?.id === sessionId ? false : state.isStreaming }
            : state,
        )
        runtime.recomputeStreamingState()
      }
      runtime.applyBufferedSnapshots(sessionId)

      // 异步补齐附件，避免切会话时被额外请求阻塞首屏消息渲染。
      void artifactsPromise
        .then((artifacts) => {
          if (currentController.signal.aborted || epochAtStart !== runtime.getResetEpoch()) return
          if (!Array.isArray(artifacts) || artifacts.length === 0) return

          const byMessageId = new Map<number, import('@/types').WorkspaceArtifact[]>()
          for (const artifact of artifacts) {
            const messageId = typeof artifact.messageId === 'number' ? artifact.messageId : null
            if (!messageId) continue
            const list = byMessageId.get(messageId) ?? []
            list.push(artifact)
            byMessageId.set(messageId, list)
          }
          if (byMessageId.size === 0) return

          set((state) => {
            let metasMutated = false
            let bodiesMutated = false
            let cacheMutated = false
            const nextMetas = state.messageMetas.slice()
            const nextBodies = { ...state.messageBodies }
            const nextRenderCache = { ...state.messageRenderCache }

            const sameArtifacts = (
              prev: import('@/types').WorkspaceArtifact[] | undefined,
              next: import('@/types').WorkspaceArtifact[],
            ) => {
              if (!Array.isArray(prev)) return false
              if (prev.length !== next.length) return false
              for (let i = 0; i < next.length; i += 1) {
                const prevId = typeof prev[i]?.id === 'number' ? prev[i].id : null
                const nextId = typeof next[i]?.id === 'number' ? next[i].id : null
                if (prevId !== nextId) return false
              }
              return true
            }

            byMessageId.forEach((artifactList, messageId) => {
              const key = messageKey(messageId)
              const body = nextBodies[key]
              if (body && !sameArtifacts(body.artifacts, artifactList)) {
                nextBodies[key] = { ...body, artifacts: artifactList }
                bodiesMutated = true
                if (nextRenderCache[key]) {
                  delete nextRenderCache[key]
                  cacheMutated = true
                }
              }

              const metaIndex = nextMetas.findIndex(
                (meta) => meta.sessionId === sessionId && messageKey(meta.id) === key,
              )
              if (metaIndex !== -1) {
                const meta = nextMetas[metaIndex]
                if (!sameArtifacts(meta.artifacts, artifactList)) {
                  nextMetas[metaIndex] = { ...meta, artifacts: artifactList }
                  metasMutated = true
                }
              }
            })

            if (!metasMutated && !bodiesMutated && !cacheMutated) {
              return state
            }

            return {
              ...(metasMutated ? { messageMetas: nextMetas } : {}),
              ...(bodiesMutated ? { messageBodies: nextBodies } : {}),
              ...(cacheMutated ? { messageRenderCache: nextRenderCache } : {}),
              ...(metasMutated ? { assistantVariantSelections: buildVariantSelections(nextMetas) } : {}),
            }
          })
        })
        .catch(() => {})
    } catch (error: any) {
      // 如果是请求被取消，静默处理，不显示错误
      if (error?.name === 'AbortError' || error?.name === 'CanceledError' || currentController.signal.aborted) {
        set((state) => ({
          isMessagesLoading: false,
          messagePaginationBySession: {
            ...state.messagePaginationBySession,
            ...(state.messagePaginationBySession[sessionId]
              ? {
                  [sessionId]: {
                    ...state.messagePaginationBySession[sessionId],
                    isLoadingOlder: false,
                  },
                }
              : {}),
          },
        }))
        return
      }
      set((state) => ({
        error: error?.response?.data?.error || error?.message || '获取消息列表失败',
        isMessagesLoading: false,
        messagePaginationBySession: {
          ...state.messagePaginationBySession,
          ...(state.messagePaginationBySession[sessionId]
            ? {
                [sessionId]: {
                  ...state.messagePaginationBySession[sessionId],
                  isLoadingOlder: false,
                },
              }
            : {}),
        },
      }))
    }
  },

  loadOlderMessages: async (sessionId: number) => {
    const paging = get().messagePaginationBySession[sessionId]
    if (!paging || paging.isLoadingOlder || !paging.hasOlder) return
    const targetPage = paging.oldestLoadedPage - 1
    if (!Number.isFinite(targetPage) || targetPage < 1) {
      set((state) => ({
        messagePaginationBySession: {
          ...state.messagePaginationBySession,
          [sessionId]: {
            ...paging,
            hasOlder: false,
            isLoadingOlder: false,
          },
        },
      }))
      return
    }
    await get().fetchMessages(sessionId, {
      mode: 'prepend',
      page: targetPage,
      limit: paging.limit || DEFAULT_MESSAGE_PAGE_LIMIT,
    })
  },

  addMessage: (message: Message) => {
    runtime.touchSessionLru(message.sessionId)
    set((state) => {
      const key = messageKey(message.id)
      const nextCache =
        message.clientMessageId && message.images && message.images.length > 0
          ? upsertBoundedImageCache(state.messageImageCache, [[message.clientMessageId, message.images]])
          : state.messageImageCache
      const renderCache = { ...state.messageRenderCache }
      delete renderCache[key]
      return {
        messageMetas: [...state.messageMetas, createMeta(message)],
        messageBodies: { ...state.messageBodies, [key]: createBody(message) },
        messageImageCache: nextCache,
        messageRenderCache: renderCache,
      }
    })
  },

  applyRenderedContent: (messageId, payload) => {
    const key = messageKey(messageId)
    set((state) => {
      const body = state.messageBodies[key]
      if (!body) return state

      const {
        contentHtml = null,
        reasoningHtml = null,
        contentVersion = body.version,
        reasoningVersion = body.reasoningVersion,
        isStreaming,
        sourceContent,
        sourceStableKey,
      } = payload

      const previous = state.messageRenderCache[key]
      if (contentVersion > body.version || reasoningVersion > body.reasoningVersion) return state
      if (sourceStableKey !== undefined && sourceStableKey !== body.stableKey) return state
      if (sourceContent !== undefined) {
        if (!body.content.startsWith(sourceContent)) return state
        if (contentVersion === body.version && sourceContent !== body.content) return state
      } else if (contentVersion !== body.version || reasoningVersion !== body.reasoningVersion) return state
      if (previous && (previous.contentVersion > contentVersion ||
          (previous.contentVersion === contentVersion && previous.isStreaming === false && isStreaming))) return state

      const resolvedSource = sourceContent ?? body.content
      const keepSourceContent =
        Boolean(isStreaming) ||
        contentVersion !== body.version ||
        resolvedSource !== body.content
      const entry = buildRenderCacheEntry(body, {
        contentHtml,
        reasoningHtml,
        contentVersion,
        reasoningVersion,
        isStreaming,
      })
      if (keepSourceContent) {
        entry.sourceContent = resolvedSource
      }
      entry.sourceStableKey = sourceStableKey ?? body.stableKey

      return {
        messageRenderCache: enforceRenderCacheLimit({
          ...state.messageRenderCache,
          [key]: entry,
        }),
      }
    })
  },

  invalidateRenderedContent: (messageId) => {
    if (typeof messageId === 'undefined') {
      set({ messageRenderCache: {} })
      return
    }
    const key = messageKey(messageId)
    set((state) => {
      if (!state.messageRenderCache[key]) return state
      const next = { ...state.messageRenderCache }
      delete next[key]
      return { messageRenderCache: next }
    })
  },

  editLastUserMessage: async (sessionId, messageId, content) => {
    const snapshot = get()
    if (snapshot.isStreaming) {
      set({ error: '正在生成新的回答，请稍后再编辑' })
      return false
    }
    if (typeof sessionId !== 'number' || !Number.isFinite(sessionId)) {
      set({ error: '会话ID无效' })
      return false
    }
    if (typeof messageId !== 'number') {
      set({ error: '仅支持编辑已落库的用户消息' })
      return false
    }

    const nextContent = typeof content === 'string' ? content.trim() : ''
    if (!nextContent) {
      set({ error: '内容不能为空' })
      return false
    }

    const meta =
      snapshot.messageMetas.find(
        (item) =>
          item.sessionId === sessionId &&
          item.role === 'user' &&
          messageKey(item.id) === messageKey(messageId),
      ) ?? null
    if (!meta) {
      set({ error: '未找到要编辑的用户消息' })
      return false
    }

    const lastUserMeta =
      snapshot.messageMetas
        .filter((item) => item.sessionId === sessionId && item.role === 'user')
        .sort((a, b) => {
          const aTime = new Date(a.createdAt).getTime()
          const bTime = new Date(b.createdAt).getTime()
          if (aTime !== bTime) return aTime - bTime
          return messageKey(a.id).localeCompare(messageKey(b.id))
        })
        .at(-1) ?? null
    if (!lastUserMeta || messageKey(lastUserMeta.id) !== messageKey(meta.id)) {
      set({ error: '仅支持编辑当前会话的上一条提问（不跨消息）' })
      return false
    }

    let resolvedMessageId = messageId

    const getUpdateErrorMessage = (failure: any) =>
      failure?.response?.data?.error ||
      failure?.data?.error ||
      failure?.error ||
      failure?.message ||
      ''

    const isMessageNotFoundFailure = (failure: any) => {
      const status = failure?.response?.status ?? failure?.status
      return getUpdateErrorMessage(failure) === 'Message not found' || status === 404
    }

    const remapLocalUserMessageId = (fromId: number, toId: number) => {
      const oldKey = messageKey(fromId)
      const newKey = messageKey(toId)
      if (oldKey === newKey) return

      set((state) => {
        let nextMetas = state.messageMetas
        let metasChanged = false

        const ensureMetas = () => {
          if (!metasChanged) {
            nextMetas = state.messageMetas.slice()
            metasChanged = true
          }
          return nextMetas
        }

        const userMetaIdx = state.messageMetas.findIndex(
          (item) =>
            item.sessionId === sessionId &&
            item.role === 'user' &&
            messageKey(item.id) === oldKey,
        )
        if (userMetaIdx !== -1) {
          const metas = ensureMetas()
          metas[userMetaIdx] = { ...metas[userMetaIdx], id: toId }
        }

        for (let i = 0; i < state.messageMetas.length; i += 1) {
          const item = state.messageMetas[i]
          if (
            item.sessionId === sessionId &&
            item.role === 'assistant' &&
            item.parentMessageId != null &&
            messageKey(item.parentMessageId) === oldKey
          ) {
            const metas = ensureMetas()
            metas[i] = { ...metas[i], parentMessageId: toId }
          }
        }

        const nextBodies = { ...state.messageBodies }
        let bodiesChanged = false
        const previousBody = nextBodies[oldKey]
        if (previousBody) {
          nextBodies[newKey] = { ...(nextBodies[newKey] ?? previousBody), id: toId }
          delete nextBodies[oldKey]
          bodiesChanged = true
        }

        const nextRenderCache = { ...state.messageRenderCache }
        let renderCacheChanged = false
        if (nextRenderCache[oldKey]) {
          if (!nextRenderCache[newKey]) {
            nextRenderCache[newKey] = nextRenderCache[oldKey]
          }
          delete nextRenderCache[oldKey]
          renderCacheChanged = true
        }

        if (!metasChanged && !bodiesChanged && !renderCacheChanged) {
          return state
        }

        return {
          ...(metasChanged
            ? {
                messageMetas: nextMetas,
                assistantVariantSelections: buildVariantSelections(nextMetas),
              }
            : {}),
          ...(bodiesChanged ? { messageBodies: nextBodies } : {}),
          ...(renderCacheChanged ? { messageRenderCache: nextRenderCache } : {}),
        }
      })
    }

    const tryUpdateUserMessage = async (targetMessageId: number) => {
      try {
        const result = await updateUserMessage(sessionId, targetMessageId, nextContent)
        return {
          success: Boolean(result?.success),
          failure: result?.success ? null : result,
        }
      } catch (failure) {
        return { success: false, failure }
      }
    }

    let updateAttempt = await tryUpdateUserMessage(resolvedMessageId)
    if (!updateAttempt.success && isMessageNotFoundFailure(updateAttempt.failure) && meta.clientMessageId) {
      try {
        const lookup = await getMessageByClientId(sessionId, meta.clientMessageId)
        const serverMsg = lookup?.data?.message
        if (serverMsg && typeof serverMsg.id === 'number') {
          resolvedMessageId = serverMsg.id
          updateAttempt = await tryUpdateUserMessage(resolvedMessageId)
          if (updateAttempt.success) {
            remapLocalUserMessageId(messageId, resolvedMessageId)
          }
        }
      } catch {
        // 保留原始编辑失败原因。
      }
    }
    if (!updateAttempt.success) {
      set({ error: getUpdateErrorMessage(updateAttempt.failure) || '编辑消息失败' })
      return false
    }

    set((state) => {
      const targetKey = messageKey(resolvedMessageId)
      const prevBody = state.messageBodies[targetKey]
      const nextBodies = { ...state.messageBodies }
      nextBodies[targetKey] = {
        ...(prevBody ?? { id: resolvedMessageId, stableKey: meta.stableKey, content: '', reasoning: '', version: 0, reasoningVersion: 0 }),
        content: nextContent,
        version: (prevBody?.version ?? 0) + 1,
      }

      const deleteKeys: string[] = []
      const nextMetas = state.messageMetas.filter((item) => {
        if (item.sessionId !== sessionId) return true
        if (item.role !== 'assistant') return true
        if (item.parentMessageId == null) return true
        const match = messageKey(item.parentMessageId) === targetKey
        if (match) {
          deleteKeys.push(messageKey(item.id))
        }
        return !match
      })

      const nextRenderCache = { ...state.messageRenderCache }
      delete nextRenderCache[targetKey]
      deleteKeys.forEach((key) => {
        delete nextBodies[key]
        delete nextRenderCache[key]
      })

      const nextMetrics = { ...(state.messageMetrics || {}) }
      deleteKeys.forEach((key) => {
        delete nextMetrics[key]
      })

      return {
        messageMetas: nextMetas,
        assistantVariantSelections: buildVariantSelections(nextMetas),
        messageBodies: nextBodies,
        messageRenderCache: nextRenderCache,
        messageMetrics: nextMetrics,
        toolEvents: state.toolEvents.filter(
          (event) => event.sessionId !== sessionId || !deleteKeys.includes(messageKey(event.messageId)),
        ),
        error: null,
      }
    })

    const targetSession = findSessionById(snapshot.sessions, snapshot.currentSession, sessionId)
    const shouldRequestWebSearch = shouldEnableWebSearchForSession(targetSession)
    const shouldRequestPythonTool = shouldEnablePythonToolForSession(targetSession)
    const enabledSkills: string[] = []
    if (shouldRequestWebSearch) {
      enabledSkills.push('web-search', 'url-reader')
    }
    if (shouldRequestPythonTool) {
      enabledSkills.push('python-runner')
    }

    // 不阻塞等待整条回复流结束：回复在后台异步进行，streamMessage 内部自行处理错误。
    // 若此处 await 完整流，调用方（编辑弹框）只能在流结束后才关闭弹框，
    // 导致整个回复期间 editOpen 保持 true；当流结束 isStreaming 变回 false、
    // canEdit 重新成立时，弹框会以 open=true 重新挂载，造成"回复完成后弹框闪现"。
    get()
      .streamMessage(sessionId, '', undefined, {
        replyToMessageId: resolvedMessageId,
        replyToClientMessageId: meta.clientMessageId ?? undefined,
        skills:
          enabledSkills.length > 0
            ? { builtin: Array.from(new Set(enabledSkills)) }
            : undefined,
      })
      .catch(() => {
        // 流式回复错误已由 streamMessage 内部处理，此处仅兜底避免未处理的 Promise rejection。
      })

    return true
  },

  regenerateAssistantMessage: async (messageId: MessageId) => {
    const snapshot = get()
    if (snapshot.isStreaming) {
      set({ error: '正在生成新的回答，请稍后重试' })
      return
    }
    const meta = snapshot.messageMetas.find(
      (item) => messageKey(item.id) === messageKey(messageId),
    )
    if (!meta || meta.role !== 'assistant' || meta.parentMessageId == null) {
      set({ error: '无法重新生成该回答' })
      return
    }
    const parentKey = messageKey(meta.parentMessageId)
    const parentMeta =
      snapshot.messageMetas.find(
        (item) =>
          item.sessionId === meta.sessionId &&
          item.role === 'user' &&
          messageKey(item.id) === parentKey,
      ) ?? null
    const targetSession = findSessionById(snapshot.sessions, snapshot.currentSession, meta.sessionId)
    const shouldRequestWebSearch = shouldEnableWebSearchForSession(targetSession)
    const shouldRequestPythonTool = shouldEnablePythonToolForSession(targetSession)
    const enabledSkills: string[] = []
    if (shouldRequestWebSearch) {
      enabledSkills.push('web-search', 'url-reader')
    }
    if (shouldRequestPythonTool) {
      enabledSkills.push('python-runner')
    }
    await snapshot.streamMessage(meta.sessionId, '', undefined, {
      replyToMessageId: typeof meta.parentMessageId === 'number' ? meta.parentMessageId : undefined,
      replyToClientMessageId:
        parentMeta?.clientMessageId ??
        (typeof meta.parentMessageId === 'string' ? meta.parentMessageId : undefined),
      skills:
        enabledSkills.length > 0
          ? { builtin: Array.from(new Set(enabledSkills)) }
          : undefined,
    })
  },

  cycleAssistantVariant: (parentKey: string, direction: 'prev' | 'next') => {
    set((state) => {
      if (!parentKey) return state
      const variants = state.messageMetas
        .filter(
          (meta) =>
            meta.role === 'assistant' &&
            meta.parentMessageId != null &&
            messageKey(meta.parentMessageId) === parentKey,
        )
        .sort((a, b) => {
          const aIndex = typeof a.variantIndex === 'number' ? a.variantIndex : null
          const bIndex = typeof b.variantIndex === 'number' ? b.variantIndex : null
          if (aIndex !== null && bIndex !== null && aIndex !== bIndex) {
            return aIndex - bIndex
          }
          const aTime = new Date(a.createdAt).getTime()
          const bTime = new Date(b.createdAt).getTime()
          if (aTime !== bTime) return aTime - bTime
          return messageKey(a.id).localeCompare(messageKey(b.id))
        })
      if (variants.length <= 1) {
        return state
      }
      const currentSelection = state.assistantVariantSelections[parentKey]
      let idx = variants.findIndex(
        (meta) => messageKey(meta.id) === messageKey(currentSelection ?? variants[variants.length - 1].id),
      )
      if (idx === -1) {
        idx = variants.length - 1
      }
      const delta = direction === 'next' ? 1 : -1
      const nextIndex = (idx + delta + variants.length) % variants.length
      const nextVariant = variants[nextIndex]
      return {
        assistantVariantSelections: {
          ...state.assistantVariantSelections,
          [parentKey]: nextVariant.id,
        },
      }
    })
  },
})
