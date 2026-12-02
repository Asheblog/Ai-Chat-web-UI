import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createChatStoreInstance } from '@/features/chat/store'
import * as chatApi from '@/features/chat/api'
import type { ChatSession } from '@/types'

vi.mock('@/features/chat/api', () => ({
  createSessionByModelId: vi.fn(),
  deleteSession: vi.fn(),
  deleteSessions: vi.fn(),
  getSessions: vi.fn(),
  getSessionsUsage: vi.fn(),
  getUsage: vi.fn(),
  getMessages: vi.fn(),
  getSessionArtifacts: vi.fn(),
  updateSession: vi.fn(),
  updateSessionModel: vi.fn(),
}))

vi.mock('@/features/chat/api/streaming', () => ({
  cancelStream: vi.fn(),
  cancelAgentStream: vi.fn().mockResolvedValue(undefined),
}))

const makeSession = (id: number): ChatSession =>
  ({
    id,
    userId: 1,
    title: `Session ${id}`,
    createdAt: new Date(Date.UTC(2026, 1, 20, 0, 0, id)).toISOString(),
    modelLabel: 'gpt-test',
    modelRawId: 'gpt-test',
    connectionId: 1,
  }) as ChatSession

const seedTwoSessions = (store: ReturnType<typeof createChatStoreInstance>, currentId: number) => {
  const s1 = makeSession(1)
  const s2 = makeSession(2)
  store.setState({
    sessions: [s1, s2],
    currentSession: currentId === 1 ? s1 : s2,
    messageMetas: [
      { id: 101, sessionId: 1, role: 'user', clientMessageId: 'cm-101', stableKey: 's1-u', createdAt: '' } as any,
      { id: 102, sessionId: 1, role: 'assistant', parentMessageId: 101, stableKey: 's1-a', createdAt: '' } as any,
      { id: 201, sessionId: 2, role: 'user', clientMessageId: 'cm-201', stableKey: 's2-u', createdAt: '' } as any,
      { id: 202, sessionId: 2, role: 'assistant', parentMessageId: 201, stableKey: 's2-a', createdAt: '' } as any,
    ],
    messageBodies: {
      '101': { id: 101, stableKey: 's1-u', content: 'q1', version: 1, reasoningVersion: 0 },
      '102': { id: 102, stableKey: 's1-a', content: 'a1', version: 1, reasoningVersion: 0 },
      '201': { id: 201, stableKey: 's2-u', content: 'q2', version: 1, reasoningVersion: 0 },
      '202': { id: 202, stableKey: 's2-a', content: 'a2', version: 1, reasoningVersion: 0 },
    },
    messageRenderCache: {
      '102': { contentHtml: '<p>a1</p>', contentVersion: 1, reasoningVersion: 0, updatedAt: 1 },
      '202': { contentHtml: '<p>a2</p>', contentVersion: 1, reasoningVersion: 0, updatedAt: 2 },
    },
    messageMetrics: {
      '102': { responseTimeMs: 100 },
      '202': { responseTimeMs: 200 },
    },
    messagesHydrated: { 1: true, 2: true },
    messagePaginationBySession: {
      1: { oldestLoadedPage: 1, newestLoadedPage: 1, totalPages: 1, limit: 20, hasOlder: false, isLoadingOlder: false },
      2: { oldestLoadedPage: 1, newestLoadedPage: 1, totalPages: 1, limit: 20, hasOlder: false, isLoadingOlder: false },
    },
    toolEvents: [
      { id: 't1', sessionId: 1, messageId: 102, tool: 'web_search', stage: 'result', createdAt: 1 } as any,
      { id: 't2', sessionId: 2, messageId: 202, tool: 'web_search', stage: 'result', createdAt: 2 } as any,
    ],
    messageImageCache: {
      'cm-101': ['data:image/png;base64,s1'],
      'cm-201': ['data:image/png;base64,s2'],
    },
    assistantVariantSelections: { '101': 102, '201': 202 },
    sessionUsageTotalsMap: {
      1: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      2: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
    },
  })

  window.localStorage.setItem('aichat:custom-request:1', '{"body":"{}"}')
  window.localStorage.setItem('aichat:custom-request:2', '{"body":"{}"}')
  window.sessionStorage.setItem('kb-selected-1', '[1]')
  window.sessionStorage.setItem('kb-selected-2', '[2]')
  window.sessionStorage.setItem(
    'aichat:chat-reading-anchor',
    JSON.stringify({ 1: { messageKey: 's1-u' }, 2: { messageKey: 's2-u' } }),
  )
}

describe('session-slice deleteSession precision cleanup', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    window.sessionStorage.clear()
    vi.mocked(chatApi.deleteSession).mockResolvedValue({ success: true } as any)
    vi.mocked(chatApi.getSessions).mockResolvedValue({ data: [makeSession(2)] } as any)
    vi.mocked(chatApi.getSessionsUsage).mockResolvedValue({ success: true, data: [] } as any)
  })

  it('deleting current session removes only its messages, caches and browser storage without wiping other sessions', async () => {
    const store = createChatStoreInstance()
    seedTwoSessions(store, 1)

    await store.getState().deleteSession(1)

    const state = store.getState()
    expect(state.currentSession).toBeNull()
    expect(state.messageMetas.map((m) => m.id)).toEqual([201, 202])
    expect(Object.keys(state.messageBodies).sort()).toEqual(['201', '202'])
    expect(Object.keys(state.messageRenderCache)).toEqual(['202'])
    expect(Object.keys(state.messageMetrics)).toEqual(['202'])
    expect(state.messagesHydrated).toEqual({ 2: true })
    expect(Object.keys(state.messagePaginationBySession)).toEqual(['2'])
    expect(state.toolEvents.map((e) => e.id)).toEqual(['t2'])
    expect(state.messageImageCache).toEqual({ 'cm-201': ['data:image/png;base64,s2'] })
    expect(state.assistantVariantSelections).toEqual({ '201': 202 })
    expect(state.sessionUsageTotalsMap[1]).toBeUndefined()
    expect(state.sessionUsageTotalsMap[2]).toBeDefined()

    expect(window.localStorage.getItem('aichat:custom-request:1')).toBeNull()
    expect(window.localStorage.getItem('aichat:custom-request:2')).toBe('{"body":"{}"}')
    expect(window.sessionStorage.getItem('kb-selected-1')).toBeNull()
    expect(window.sessionStorage.getItem('kb-selected-2')).toBe('[2]')
    expect(JSON.parse(window.sessionStorage.getItem('aichat:chat-reading-anchor') || '{}')).toEqual({
      '2': { messageKey: 's2-u' },
    })
  })

  it('deleting a non-current session still cleans all of its state and storage while preserving current session', async () => {
    const store = createChatStoreInstance()
    seedTwoSessions(store, 2)

    await store.getState().deleteSession(1)

    const state = store.getState()
    expect(state.currentSession?.id).toBe(2)
    expect(state.messageMetas.map((m) => m.id)).toEqual([201, 202])
    expect(state.messageBodies['101']).toBeUndefined()
    expect(state.messageRenderCache['102']).toBeUndefined()
    expect(state.toolEvents.map((e) => e.id)).toEqual(['t2'])
    expect(state.messageImageCache['cm-101']).toBeUndefined()
    expect(window.localStorage.getItem('aichat:custom-request:1')).toBeNull()
    expect(window.sessionStorage.getItem('kb-selected-1')).toBeNull()
  })
})
