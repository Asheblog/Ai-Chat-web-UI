import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createChatStoreInstance } from '@/features/chat/store'
import * as chatApi from '@/features/chat/api'
import * as streamingApi from '@/features/chat/api/streaming'
import type { ChatSession } from '@/types'

vi.mock('@/features/chat/api', () => ({
  streamChat: vi.fn(),
  getUsage: vi.fn().mockResolvedValue({ data: {} }),
  getSessionsUsage: vi.fn().mockResolvedValue({ data: [] }),
  getMessageByClientId: vi.fn().mockResolvedValue({ data: null }),
  getMessages: vi.fn(),
  getSessionArtifacts: vi.fn(),
  createSessionByModelId: vi.fn(),
  deleteSession: vi.fn(),
  deleteSessions: vi.fn(),
  getSessions: vi.fn(),
  updateSession: vi.fn(),
  updateSessionModel: vi.fn(),
  updateUserMessage: vi.fn(),
}))
vi.mock('@/features/chat/api/streaming', () => ({
  cancelStream: vi.fn(),
  cancelAgentStream: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/features/chat/api/sessions', () => ({
  summarizeSessionTitle: vi.fn().mockResolvedValue(null),
}))

const buildSession = (): ChatSession =>
  ({
    id: 501,
    userId: 1,
    title: 'Streaming Session',
    createdAt: new Date().toISOString(),
    connectionId: 1,
    modelLabel: 'gpt-test',
    modelRawId: 'gpt-test',
  }) as ChatSession

const flushMicrotasks = () => new Promise((resolve) => setTimeout(resolve, 0))

describe('account reset keeps F8 semantics', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('aborts only the local subscription and leaves the server-side run alive', async () => {
    const store = createChatStoreInstance()
    const session = buildSession()
    store.setState({ sessions: [session], currentSession: session })

    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let started = false

    vi.mocked(chatApi.streamChat).mockImplementation(async function* () {
      started = true
      yield { type: 'start', messageId: 1, assistantMessageId: 2 }
      await gate
      yield { type: 'content', content: 'LATE CONTENT' }
    } as any)

    const running = store.getState().streamMessage(501, 'hello')
    await flushMicrotasks()
    expect(started).toBe(true)
    expect(store.getState().messageMetas.length).toBeGreaterThan(0)

    store.getState().resetAccountState()

    expect(streamingApi.cancelStream).toHaveBeenCalled()
    // 账号重置不得请求服务端中止运行：运行继续执行与持久化，重登后仍可取回（ADR 0052）
    expect(streamingApi.cancelAgentStream).not.toHaveBeenCalled()
    expect(store.getState().sessions).toEqual([])
    expect(store.getState().messageMetas).toEqual([])

    release()
    await running

    expect(store.getState().messageMetas).toEqual([])
    expect(store.getState().messageBodies).toEqual({})
    expect(store.getState().isStreaming).toBe(false)
  })
})
