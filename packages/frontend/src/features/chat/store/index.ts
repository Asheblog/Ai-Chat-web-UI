import { create } from 'zustand'
import { shallow } from 'zustand/shallow'
import { cancelStream } from '@/features/chat/api/streaming'
import { registerAccountResetHandler } from '@/store/account-reset'
import type { ChatStore } from './types'
import { createChatStoreRuntime } from './runtime'
import { createInitialShareSelection } from './utils'
import { createSessionSlice } from './slices/session-slice'
import { createUsageSlice } from './slices/usage-slice'
import { createMessageSlice } from './slices/message-slice'
import { createStreamSlice } from './slices/stream-slice'
import { createShareSlice } from './slices/share-slice'

export const createChatStoreInstance = () =>
  create<ChatStore>((set, get, _api) => {
    const runtime = createChatStoreRuntime(set, get)
    return {
      ...createSessionSlice(set, get, runtime),
      ...createUsageSlice(set, get, runtime),
      ...createMessageSlice(set, get, runtime),
      ...createStreamSlice(set, get, runtime),
      ...createShareSlice(set, get, runtime),
      clearError: () => set({ error: null }),
      resetAccountState: () => {
        runtime.bumpResetEpoch()
        runtime.abortPendingMessagesFetch()
        runtime.stopAllMessagePollers()
        for (const stream of Array.from(runtime.activeStreams.values())) {
          stream.stopRequested = true
          try {
            cancelStream(stream.streamKey)
          } catch {
            // ignore
          }
          runtime.clearActiveStream(stream)
        }
        runtime.resetSessionLru()
        set({
          currentSession: null,
          sessions: [],
          messageMetas: [],
          messageBodies: {},
          messageRenderCache: {},
          isSessionsLoading: false,
          isMessagesLoading: false,
          isStreaming: false,
          activeStreamSessionId: null,
          error: null,
          messageImageCache: {},
          messagesHydrated: {},
          messagePaginationBySession: {},
          usageCurrent: null,
          usageLastRound: null,
          usageTotals: null,
          sessionUsageTotalsMap: {},
          toolEvents: [],
          assistantVariantSelections: {},
          messageMetrics: {},
          shareSelection: createInitialShareSelection(),
          streamingSessions: {},
          activeStreamCount: 0,
        })
      },
    }
  })

export const useChatStore = createChatStoreInstance()

registerAccountResetHandler(() => {
  useChatStore.getState().resetAccountState()
})

const buildSelector =
  <TSelected,>(selector: (state: ChatStore) => TSelected) =>
  (state: ChatStore) =>
    selector(state)

type ChatSessionsSelectorSlice = Pick<
  ChatStore,
  | 'sessions'
  | 'currentSession'
  | 'isSessionsLoading'
  | 'error'
  | 'fetchSessions'
  | 'createSession'
  | 'selectSession'
  | 'deleteSession'
  | 'updateSessionTitle'
  | 'switchSessionModel'
  | 'updateSessionPrefs'
  | 'toggleSessionPin'
  | 'clearCurrentSession'
>

export const useChatSessions = <TSelected,>(
  selector: (slice: ChatSessionsSelectorSlice) => TSelected,
) =>
  useChatStore(buildSelector(selector), shallow)

type ChatMessagesSelectorSlice = Pick<
  ChatStore,
  | 'messageMetas'
  | 'messageBodies'
  | 'messageRenderCache'
  | 'messageImageCache'
  | 'messagesHydrated'
  | 'messagePaginationBySession'
  | 'isMessagesLoading'
  | 'toolEvents'
  | 'assistantVariantSelections'
  | 'fetchMessages'
  | 'loadOlderMessages'
  | 'addMessage'
  | 'applyRenderedContent'
  | 'invalidateRenderedContent'
  | 'editLastUserMessage'
  | 'regenerateAssistantMessage'
  | 'cycleAssistantVariant'
>

export const useChatMessages = <TSelected,>(
  selector: (slice: ChatMessagesSelectorSlice) => TSelected,
) =>
  useChatStore(buildSelector(selector), shallow)

type ChatStreamingSelectorSlice = Pick<
  ChatStore,
  | 'isStreaming'
  | 'activeStreamSessionId'
  | 'activeStreamCount'
  | 'streamingSessions'
  | 'sendMessage'
  | 'streamMessage'
  | 'stopStreaming'
>

export const useChatStreaming = <TSelected,>(
  selector: (slice: ChatStreamingSelectorSlice) => TSelected,
) =>
  useChatStore(buildSelector(selector), shallow)

export type { ChatStore }
