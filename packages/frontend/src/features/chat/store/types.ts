import type { ToolLogCoverage } from '@aichat/shared/tool-operations'
import type {
  ChatSession,
  ChatState,
  ChatStopReason,
  Message,
  MessageBody,
  MessageMeta,
  MessageRenderCacheEntry,
  MessageStreamMetrics,
  ToolEvent,
  SkillRuntimeReference,
} from '@/types'
import type { ModelItem } from '@/store/models-store'
import type { ReasoningEffortSelection } from '@/types/chat'
import type { StateCreator, StoreApi } from 'zustand'

export type MessageId = number | string

export type StreamSendOptions = {
  reasoningEnabled?: boolean
  reasoningEffort?: 'low' | 'medium' | 'high' | 'max' | 'xhigh'
  saveReasoning?: boolean
  skills?: {
    builtin?: string[]
    enabled?: SkillRuntimeReference[]
    overrides?: Record<string, Record<string, unknown>>
  }
  replyToMessageId?: number | string
  replyToClientMessageId?: string
  traceEnabled?: boolean
  contextEnabled?: boolean
  clientMessageId?: string
  customBody?: Record<string, any>
  customHeaders?: Array<{ name: string; value: string }>
  streamKey?: string
  knowledgeBaseIds?: number[]
}

export interface ShareSelectionState {
  enabled: boolean
  sessionId: number | null
  selectedMessageIds: number[]
}

export interface StreamUsageSnapshot {
  prompt_tokens?: number
  completion_tokens?: number
  total_tokens?: number
  context_limit?: number | null
  context_remaining?: number | null
}

export interface StreamCompletionSnapshot {
  actorKey?: string
  sessionId: number
  messageId: number | null
  clientMessageId: string | null
  content: string
  reasoning: string
  reasoningPlayedLength?: number | null
  usage?: StreamUsageSnapshot | null
  toolEvents?: ToolEvent[]
  toolLogCoverage?: ToolLogCoverage
  reasoningStatus?: MessageMeta['reasoningStatus']
  streamStatus?: MessageMeta['streamStatus']
  stopReason?: MessageMeta['stopReason']
  finalAnswerGenerated?: MessageMeta['finalAnswerGenerated']
  completedAt: number
  updatedAt?: number
  metrics?: MessageStreamMetrics | null
}

export interface StreamAccumulator {
  sessionId: number
  assistantId: MessageId
  content: string
  reasoning: string
  reasoningPlayedLength: number
  pendingContent: string
  pendingReasoning: string
  pendingMeta: Partial<
    Pick<
      MessageMeta,
      | 'streamStatus'
      | 'reasoningStatus'
      | 'reasoningIdleMs'
      | 'reasoningDurationSeconds'
      | 'reasoningUnavailableCode'
      | 'reasoningUnavailableReason'
      | 'reasoningUnavailableSuggestion'
      | 'stopReason'
      | 'finalAnswerGenerated'
    >
  >
  terminalStreamStatus?: 'done' | 'cancelled' | 'error'
  flushTimer: ReturnType<typeof setTimeout> | null
  reasoningDesired: boolean
  reasoningActivated: boolean
  clientMessageId: string | null
  webSearchRequested: boolean
  assistantClientMessageId?: string | null
  lastUsage?: StreamUsageSnapshot | null
  startedAt: number
  firstChunkAt?: number | null
  completedAt?: number | null
  /** 后端发送的 metrics，优先使用 */
  serverMetrics?: MessageStreamMetrics | null
  /** complete 事件下发的终止原因与最终回答标记（不推导） */
  stopReason?: ChatStopReason
  finalAnswerGenerated?: boolean
  lastSnapshotPersistedAt?: number
}

export type ActiveStreamEntry = StreamAccumulator & {
  streamKey: string
  stopRequested: boolean
}

export interface SessionSlice {
  fetchSessions: () => Promise<void>
  createSession: (
    modelId: string,
    title?: string,
    connectionId?: number,
    rawId?: string,
    systemPrompt?: string | null,
    options?: { reasoningEffort?: ReasoningEffortSelection },
  ) => Promise<ChatSession | null>
  selectSession: (sessionId: number) => void
  deleteSession: (sessionId: number) => Promise<void>
  updateSessionTitle: (sessionId: number, title: string) => Promise<void>
  switchSessionModel: (sessionId: number, model: ModelItem) => Promise<void>
  updateSessionPrefs: (
    sessionId: number,
    prefs: Partial<{
      reasoningEnabled: boolean
      reasoningEffort: 'low' | 'medium' | 'high' | 'max' | 'xhigh' | null
      systemPrompt: string | null
      knowledgeBaseIds: number[]
    }>,
  ) => Promise<boolean>
  toggleSessionPin: (sessionId: number, pinned: boolean) => Promise<boolean>
  clearSessions: (excludePinned: boolean) => Promise<{ deletedCount: number; failedCount: number } | null>
  clearCurrentSession: () => void
}

export interface UsageSlice {
  fetchSessionsUsage: () => Promise<void>
  fetchUsage: (sessionId: number) => Promise<void>
}

export interface MessageSlice {
  fetchMessages: (
    sessionId: number,
    options?: {
      page?: number | 'latest'
      mode?: 'replace' | 'prepend'
      limit?: number
    },
  ) => Promise<void>
  loadOlderMessages: (sessionId: number) => Promise<void>
  addMessage: (message: Message) => void
  applyRenderedContent: (
    messageId: MessageId,
    payload: {
      sourceContent?: string
      sourceStableKey?: string
      contentHtml?: string | null
      reasoningHtml?: string | null
      contentVersion?: number
      reasoningVersion?: number
      isStreaming?: boolean
    },
  ) => void
  invalidateRenderedContent: (messageId?: MessageId) => void
  editLastUserMessage: (sessionId: number, messageId: MessageId, content: string) => Promise<boolean>
  regenerateAssistantMessage: (messageId: MessageId) => Promise<void>
  cycleAssistantVariant: (parentKey: string, direction: 'prev' | 'next') => void
}

/** 停止指定 run 的目标；无参调用保留 composer 的当前会话批量语义。 */
export interface StopStreamingTarget {
  sessionId: number
  messageId?: number | string
  clientMessageId?: string | null
}

export interface StreamSlice {
  sendMessage: (sessionId: number, content: string) => Promise<void>
  streamMessage: (
    sessionId: number,
    content: string,
    images?: Array<{ data: string; mime: string }>,
    options?: StreamSendOptions,
  ) => Promise<void>
  stopStreaming: (target?: StopStreamingTarget) => void
}

export interface ShareSlice {
  enterShareSelectionMode: (sessionId: number, messageId?: number) => void
  toggleShareSelection: (sessionId: number, messageId: number) => void
  setShareSelection: (sessionId: number, messageIds: number[]) => void
  clearShareSelection: () => void
  exitShareSelectionMode: () => void
}

export interface CommonSlice {
  clearError: () => void
  resetAccountState: () => void
}

export type ChatStore = ChatState &
  SessionSlice &
  UsageSlice &
  MessageSlice &
  StreamSlice &
  ShareSlice &
  CommonSlice

export type ChatStoreSetState = Parameters<StateCreator<ChatStore>>[0]
export type ChatStoreGetState = Parameters<StateCreator<ChatStore>>[1]
export type ChatStoreApi = StoreApi<ChatStore>

export interface ChatStoreRuntime {
  activeStreams: Map<string, ActiveStreamEntry>
  streamingPollers: Map<number, ReturnType<typeof setInterval>>
  registerActiveStream: (entry: ActiveStreamEntry) => void
  unregisterActiveStream: (streamKey: string) => void
  findStreamByAssistantId: (messageId: MessageId | null | undefined) => ActiveStreamEntry | null
  findStreamByClientMessageId: (clientMessageId?: string | null) => ActiveStreamEntry | null
  stopMessagePoller: (messageId: number) => void
  stopAllMessagePollers: () => void
  persistSnapshotForStream: (stream: ActiveStreamEntry | null) => void
  persistCompletionRecord: (snapshot: StreamCompletionSnapshot) => void
  recomputeStreamingState: () => void
  streamingFlagUpdate: (state: ChatState, sessionId: number | null, streaming: boolean) => Partial<ChatState>
  applyBufferedSnapshots: (sessionId: number) => void
  applyServerMessageSnapshot: (message: Message) => void
  updateMetaStreamStatus: (
    messageId: MessageId,
    status: MessageMeta['streamStatus'],
    streamError?: string | null,
  ) => void
  startMessageProgressWatcher: (sessionId: number, messageId: number) => void
  flushStreamBuffer: (stream: ActiveStreamEntry | null, force?: boolean) => void
  scheduleFlush: (stream: ActiveStreamEntry | null) => void
  clearActiveStream: (stream: ActiveStreamEntry | null) => void
  removeCompletionSnapshot: (
    sessionId: number,
    opts: { messageId?: number | null; clientMessageId?: string | null },
  ) => void
  getSessionCompletionSnapshots: (sessionId: number) => StreamCompletionSnapshot[]
  snapshotDebug: (...args: any[]) => void
  touchSessionLru: (sessionId: number) => void
  removeSessionLru: (sessionId: number) => void
  resetSessionLru: () => void
  collectEvictableSessions: (
    hydrated: Record<number, boolean>,
    protectedSessionIds: Set<number>,
    maxSessions?: number,
  ) => number[]
  beginMessagesFetchAbortController: () => AbortController
  abortPendingMessagesFetch: () => void
  getResetEpoch: () => number
  bumpResetEpoch: () => number
}

export type ChatSliceCreator<T> = (
  set: ChatStoreSetState,
  get: ChatStoreGetState,
  runtime: ChatStoreRuntime,
) => T
