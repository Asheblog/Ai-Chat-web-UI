import { getMessageProgress } from '@/features/chat/api'
import type { Message } from '@/types'
import type {
  ActiveStreamEntry,
  ChatStoreGetState,
  MessageId,
} from '../types'

export interface ProgressWatcherRuntime {
  streamingPollers: Map<number, ReturnType<typeof setInterval>>
  stopMessagePoller: (messageId: number) => void
  stopAllMessagePollers: () => void
  startMessageProgressWatcher: (sessionId: number, messageId: number) => void
}

/** 每个轮询实例自己的标记：同一条消息停止后重启会创建新实例，旧实例的回调一律作废。 */
type WatcherInstance = {
  retryTimer: ReturnType<typeof setTimeout> | null
}

export const createProgressWatcherRuntime = (deps: {
  get: ChatStoreGetState
  findStreamByAssistantId: (messageId: MessageId | null | undefined) => ActiveStreamEntry | null
  applyServerMessageSnapshot: (message: Message) => void
}): ProgressWatcherRuntime => {
  const streamingPollers = new Map<number, ReturnType<typeof setInterval>>()
  const watchers = new Map<number, WatcherInstance>()

  const clearRetryTimer = (instance: WatcherInstance) => {
    if (instance.retryTimer != null) {
      clearTimeout(instance.retryTimer)
      instance.retryTimer = null
    }
  }

  const stopMessagePoller = (messageId: number) => {
    const instance = watchers.get(messageId)
    if (instance) {
      clearRetryTimer(instance)
      watchers.delete(messageId)
    }
    const timer = streamingPollers.get(messageId)
    if (timer) {
      clearInterval(timer)
      streamingPollers.delete(messageId)
    }
  }

  const stopAllMessagePollers = () => {
    watchers.forEach((instance) => clearRetryTimer(instance))
    watchers.clear()
    streamingPollers.forEach((timer) => clearInterval(timer))
    streamingPollers.clear()
  }

  const startMessageProgressWatcher = (sessionId: number, messageId: number) => {
    if (typeof messageId !== 'number' || Number.isNaN(messageId)) return
    if (deps.findStreamByAssistantId(messageId)) return
    if (watchers.has(messageId)) return

    const instance: WatcherInstance = { retryTimer: null }
    watchers.set(messageId, instance)
    const isCurrentInstance = () => watchers.get(messageId) === instance

    // 定时重试只允许当前实例续跑：停止、账号重置或同号重启后旧实例不得再发请求
    const scheduleRetry = (delayMs: number) => {
      if (!isCurrentInstance()) return
      clearRetryTimer(instance)
      instance.retryTimer = setTimeout(() => {
        instance.retryTimer = null
        if (!isCurrentInstance()) return
        void poll()
      }, delayMs)
    }

    async function poll(): Promise<void> {
      // 请求前：已被停止或被同号新实例替换的轮询不得再发请求
      if (!isCurrentInstance()) return
      const snapshot = deps.get()
      if (snapshot.currentSession?.id !== sessionId) {
        scheduleRetry(500)
        return
      }
      try {
        const response = await getMessageProgress(sessionId, messageId)
        // 成功回调：请求在途期间轮询可能已停止或已重启，晚到响应必须丢弃
        // 避免把上一个账号/会话的进度快照写回当前 store
        if (!isCurrentInstance()) return
        const payload = response?.data?.message ?? (response?.data as Message | undefined)
        if (payload) {
          deps.applyServerMessageSnapshot(payload)
          if (payload.streamStatus && payload.streamStatus !== 'streaming') {
            stopMessagePoller(messageId)
            // 终态已由 progress 快照写入 store，避免再全量 replace messages
            deps.get().fetchSessionsUsage().catch(() => {})
            return
          }
        }
      } catch (error: any) {
        // 异常回调：旧实例的 403/404 不得停掉同号新实例的轮询
        if (!isCurrentInstance()) return
        const status = error?.response?.status
        if (status === 404 || status === 403) {
          stopMessagePoller(messageId)
          return
        }
      }
      scheduleRetry(1500)
    }

    void poll()
  }

  return {
    streamingPollers,
    stopMessagePoller,
    stopAllMessagePollers,
    startMessageProgressWatcher,
  }
}
