import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createChatStoreInstance } from '@/features/chat/store'
import { createChatStoreRuntime } from '@/features/chat/store/runtime'
import * as chatApi from '@/features/chat/api'
import type { ChatSession } from '@/types'

vi.mock('@/features/chat/api', () => ({
  getMessageProgress: vi.fn(),
  getMessageByClientId: vi.fn(),
  getMessages: vi.fn(),
  getSessionArtifacts: vi.fn(),
  getSessionsUsage: vi.fn().mockResolvedValue({ data: [] }),
  getUsage: vi.fn().mockResolvedValue({ data: {} }),
}))

const flushTurn = () => new Promise((resolve) => setTimeout(resolve, 0))

const buildSession = (id = 1): ChatSession =>
  ({
    id,
    title: `Session ${id}`,
    createdAt: new Date(Date.UTC(2026, 1, 20, 0, 0, id)).toISOString(),
    modelLabel: 'gpt-test',
    modelRawId: 'gpt-test',
    connectionId: 1,
  }) as ChatSession

const progressMessage = (id: number, content: string, streamStatus: 'streaming' | 'done') => ({
  id,
  sessionId: 1,
  role: 'assistant',
  content,
  createdAt: new Date().toISOString(),
  streamStatus,
})

const seedEmptySession = (store: ReturnType<typeof createChatStoreInstance>) => {
  const session = buildSession(1)
  store.setState({ sessions: [session], currentSession: session, messageMetas: [], messageBodies: {} })
}

const seedStreamingAssistant = (store: ReturnType<typeof createChatStoreInstance>, id: number) => {
  const session = buildSession(1)
  store.setState({
    sessions: [session],
    currentSession: session,
    messageMetas: [
      {
        id,
        sessionId: 1,
        role: 'assistant',
        stableKey: `assistant-${id}`,
        createdAt: new Date().toISOString(),
        streamStatus: 'streaming',
      } as any,
    ],
    messageBodies: {
      [String(id)]: { id, stableKey: `assistant-${id}`, content: '', reasoning: '', version: 0, reasoningVersion: 0 },
    },
  })
}

/** 停止并立即重启同一条消息的轮询：模拟切会话/账号重置后重新进入同一会话 */
const stopAndRestartWatcher = (runtime: ReturnType<typeof createChatStoreRuntime>) => {
  runtime.startMessageProgressWatcher(1, 88)
  runtime.stopAllMessagePollers()
  runtime.startMessageProgressWatcher(1, 88)
}

describe('progress watcher 旧实例隔离', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('drops a progress response that resolves after the poller was stopped', async () => {
    const store = createChatStoreInstance()
    const runtime = createChatStoreRuntime(store.setState, store.getState)
    seedEmptySession(store)

    let resolveProgress: (value: any) => void = () => {}
    vi.mocked(chatApi.getMessageProgress).mockImplementation(
      () => new Promise((resolve) => { resolveProgress = resolve }) as any,
    )

    runtime.startMessageProgressWatcher(1, 77)
    expect(chatApi.getMessageProgress).toHaveBeenCalledTimes(1)

    // 切会话或账号重置会停止全部轮询；在途请求的响应必须被丢弃
    runtime.stopAllMessagePollers()
    resolveProgress({
      data: {
        message: {
          id: 77,
          sessionId: 1,
          role: 'assistant',
          content: 'STALE ACCOUNT CONTENT',
          createdAt: new Date().toISOString(),
        },
      },
    })
    await flushTurn()

    expect(store.getState().messageMetas).toEqual([])
    expect(store.getState().messageBodies).toEqual({})
  })

  it('ignores a stale success response after the same message id is restarted', async () => {
    const store = createChatStoreInstance()
    const runtime = createChatStoreRuntime(store.setState, store.getState)
    seedStreamingAssistant(store, 88)
    const deferred: Array<(value: any) => void> = []
    vi.mocked(chatApi.getMessageProgress).mockImplementation(
      () => new Promise((resolve) => { deferred.push(resolve) }) as any,
    )

    stopAndRestartWatcher(runtime)
    expect(deferred).toHaveLength(2)

    deferred[0]({ data: { message: progressMessage(88, 'STALE CONTENT', 'streaming') } })
    await flushTurn()
    expect(store.getState().messageBodies['88']?.content).toBe('')

    deferred[1]({ data: { message: progressMessage(88, 'FRESH CONTENT', 'done') } })
    await flushTurn()
    expect(store.getState().messageBodies['88']?.content).toBe('FRESH CONTENT')
    runtime.stopAllMessagePollers()
  })

  it('does not let a stale 404 stop the restarted watcher', async () => {
    const store = createChatStoreInstance()
    const runtime = createChatStoreRuntime(store.setState, store.getState)
    seedStreamingAssistant(store, 88)
    const deferred: Array<{ resolve: (value: any) => void; reject: (error: any) => void }> = []
    vi.mocked(chatApi.getMessageProgress).mockImplementation(
      () => new Promise((resolve, reject) => { deferred.push({ resolve, reject }) }) as any,
    )

    stopAndRestartWatcher(runtime)
    expect(deferred).toHaveLength(2)

    deferred[0].reject({ response: { status: 404 } })
    await flushTurn()

    deferred[1].resolve({ data: { message: progressMessage(88, 'FRESH AFTER 404', 'done') } })
    await flushTurn()
    expect(store.getState().messageBodies['88']?.content).toBe('FRESH AFTER 404')
    runtime.stopAllMessagePollers()
  })

  it('stops scheduling requests once the watcher is stopped', async () => {
    vi.useFakeTimers()
    try {
      const store = createChatStoreInstance()
      const runtime = createChatStoreRuntime(store.setState, store.getState)
      seedStreamingAssistant(store, 88)
      vi.mocked(chatApi.getMessageProgress).mockResolvedValue({
        data: { message: progressMessage(88, 'partial', 'streaming') },
      } as any)

      runtime.startMessageProgressWatcher(1, 88)
      await vi.advanceTimersByTimeAsync(0)
      expect(chatApi.getMessageProgress).toHaveBeenCalledTimes(1)

      runtime.stopAllMessagePollers()
      await vi.advanceTimersByTimeAsync(5000)
      expect(chatApi.getMessageProgress).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

})

describe('progress watcher 正常轮询', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('still applies progress while the watcher stays active', async () => {
    const store = createChatStoreInstance()
    const runtime = createChatStoreRuntime(store.setState, store.getState)
    seedStreamingAssistant(store, 88)
    vi.mocked(chatApi.getMessageProgress).mockResolvedValue({
      data: { message: progressMessage(88, '进度正文', 'done') },
    } as any)

    runtime.startMessageProgressWatcher(1, 88)
    await flushTurn()

    expect(store.getState().messageBodies['88']?.content).toBe('进度正文')
    runtime.stopAllMessagePollers()
  })
})
