import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createChatStoreInstance } from '@/features/chat/store'
import { MAX_HYDRATED_SESSIONS, MAX_IMAGE_CACHE_ENTRIES } from '@/features/chat/store/utils/session-memory'
import * as chatApi from '@/features/chat/api'
import type { ChatSession, Message } from '@/types'

vi.mock('@/features/chat/api', () => ({
  getMessageByClientId: vi.fn(),
  getMessages: vi.fn(),
  getSessionArtifacts: vi.fn(),
  updateUserMessage: vi.fn(),
}))

const makeSession = (id: number): ChatSession =>
  ({
    id,
    title: `Session ${id}`,
    createdAt: new Date(Date.UTC(2026, 1, 20, 0, 0, id)).toISOString(),
    modelLabel: 'gpt-test',
    modelRawId: 'gpt-test',
    connectionId: 1,
  }) as ChatSession

const makeMessages = (sessionId: number): Message[] => [
  {
    id: sessionId * 100 + 1,
    sessionId,
    role: 'user',
    clientMessageId: `client-${sessionId}`,
    content: `prompt-${sessionId}`,
    createdAt: new Date(Date.UTC(2026, 1, 20, 0, 0, 1)).toISOString(),
  },
  {
    id: sessionId * 100 + 2,
    sessionId,
    role: 'assistant',
    content: `answer-${sessionId}`,
    createdAt: new Date(Date.UTC(2026, 1, 20, 0, 0, 2)).toISOString(),
  },
]

describe('message-slice LRU, image cache bounds, artifacts signal, and render cache slimming', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(chatApi.getSessionArtifacts).mockResolvedValue([])
  })

  it('evicts the least recently visited session when exceeding MAX_HYDRATED_SESSIONS and refreshes recency on selectSession', async () => {
    const store = createChatStoreInstance()
    const sessions = Array.from({ length: MAX_HYDRATED_SESSIONS + 2 }, (_, idx) => makeSession(idx + 1))
    store.setState({ sessions })

    vi.mocked(chatApi.getMessages).mockImplementation(async (sessionId: number) => ({
      data: makeMessages(sessionId),
      pagination: { page: 1, totalPages: 1, limit: 20, total: 2 },
    }) as any)

    for (let id = 1; id <= MAX_HYDRATED_SESSIONS; id += 1) {
      store.setState({ currentSession: sessions[id - 1] })
      await store.getState().fetchMessages(id)
    }
    expect(Object.keys(store.getState().messagesHydrated)).toHaveLength(MAX_HYDRATED_SESSIONS)

    // Revisit session 1 so session 2 becomes the least recently used
    store.getState().selectSession(1)

    // Load session 9 -> should evict session 2 (not session 1)
    store.setState({ currentSession: sessions[8] })
    await store.getState().fetchMessages(9)

    const state = store.getState()
    expect(Object.keys(state.messagesHydrated)).toHaveLength(MAX_HYDRATED_SESSIONS)
    expect(state.messagesHydrated[1]).toBe(true)
    expect(state.messagesHydrated[2]).toBeUndefined()
    expect(state.messageMetas.some((m) => m.sessionId === 2)).toBe(false)
    expect(state.messageBodies['201']).toBeUndefined()
    expect(state.messageBodies['202']).toBeUndefined()
    expect(state.messagePaginationBySession[2]).toBeUndefined()
  })

  it('caps messageImageCache at MAX_IMAGE_CACHE_ENTRIES', () => {
    const store = createChatStoreInstance()
    for (let i = 1; i <= MAX_IMAGE_CACHE_ENTRIES + 5; i += 1) {
      store.getState().addMessage({
        id: i,
        sessionId: 1,
        role: 'user',
        clientMessageId: `img-client-${i}`,
        content: `msg-${i}`,
        images: [`data:image/png;base64,${i}`],
        createdAt: new Date().toISOString(),
      })
    }
    const keys = Object.keys(store.getState().messageImageCache)
    expect(keys).toHaveLength(MAX_IMAGE_CACHE_ENTRIES)
    expect(store.getState().messageImageCache['img-client-1']).toBeUndefined()
    expect(store.getState().messageImageCache[`img-client-${MAX_IMAGE_CACHE_ENTRIES + 5}`]).toBeDefined()
  })

  it('passes AbortSignal to getSessionArtifacts and aborts prior fetch on fast session switch', async () => {
    const store = createChatStoreInstance()
    const s1 = makeSession(1)
    const s2 = makeSession(2)
    store.setState({ sessions: [s1, s2], currentSession: s1 })

    const signals: AbortSignal[] = []
    vi.mocked(chatApi.getMessages).mockImplementation(async (sid, signal) => {
      if (signal) signals.push(signal)
      return {
        data: makeMessages(sid),
        pagination: { page: 1, totalPages: 1, limit: 20, total: 2 },
      } as any
    })
    const artifactSignals: Array<AbortSignal | undefined> = []
    vi.mocked(chatApi.getSessionArtifacts).mockImplementation(async (_sid, _mid, signal) => {
      artifactSignals.push(signal)
      return []
    })

    await store.getState().fetchMessages(1)
    expect(artifactSignals[0]).toBeInstanceOf(AbortSignal)
    expect(artifactSignals[0]?.aborted).toBe(false)

    store.setState({ currentSession: s2 })
    await store.getState().fetchMessages(2)
    expect(artifactSignals[0]?.aborted).toBe(true)
    expect(artifactSignals[1]?.aborted).toBe(false)
  })

  it('omits redundant sourceContent and null reasoningHtml on settled render cache entries', () => {
    const store = createChatStoreInstance()
    const body = {
      id: 1,
      stableKey: 'k1',
      content: 'settled markdown text',
      reasoning: '',
      version: 1,
      reasoningVersion: 0,
    }
    store.setState({ messageBodies: { '1': body }, messageRenderCache: {} })
    store.getState().applyRenderedContent(1, {
      contentHtml: '<p>settled markdown text</p>',
      reasoningHtml: null,
      contentVersion: 1,
      reasoningVersion: 0,
      isStreaming: false,
      sourceContent: 'settled markdown text',
      sourceStableKey: 'k1',
    })
    const cached = store.getState().messageRenderCache['1']
    expect(cached?.contentHtml).toBe('<p>settled markdown text</p>')
    expect(cached?.sourceContent).toBeUndefined()
    expect(Object.prototype.hasOwnProperty.call(cached, 'reasoningHtml')).toBe(false)
  })
})
