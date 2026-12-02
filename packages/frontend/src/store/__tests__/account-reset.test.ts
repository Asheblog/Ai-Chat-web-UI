import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearAccountBrowserStorage,
  registerAccountResetHandler,
  runAccountResetHandlers,
} from '@/store/account-reset'
import { useAuthStore } from '@/store/auth-store'
import { useChatStore } from '@/store/chat-store'
import { useSettingsStore } from '@/store/settings-store'
import { useModelsStore } from '@/store/models-store'
import { useWebSearchPreferenceStore } from '@/store/web-search-preference-store'
import { usePythonToolPreferenceStore } from '@/store/python-tool-preference-store'
import { useDeepResearchPreferenceStore } from '@/store/deep-research-preference-store'
import { useReasoningEffortPreferenceStore } from '@/store/reasoning-effort-preference-store'
import * as authApi from '@/features/auth/api'

vi.mock('@/features/auth/api', () => ({
  getActorContext: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(),
  register: vi.fn(),
}))

const seedAccountState = (userId = 1) => {
  useAuthStore.setState({
    actor: {
      type: 'user',
      id: userId,
      username: `user-${userId}`,
      role: 'ADMIN',
      status: 'ACTIVE',
      identifier: `user:${userId}`,
    },
    user: {
      id: userId,
      username: `user-${userId}`,
      role: 'ADMIN',
      status: 'ACTIVE',
      createdAt: '2026-01-01T00:00:00.000Z',
    },
    actorState: 'authenticated',
  })

  useChatStore.setState({
    sessions: [{ id: 10, title: 'Secret Session' } as any],
    currentSession: { id: 10, title: 'Secret Session' } as any,
    messageMetas: [{ id: 100, sessionId: 10, role: 'user', stableKey: 'k1', createdAt: '' } as any],
    messageBodies: { '100': { id: 100, stableKey: 'k1', content: 'secret', version: 1, reasoningVersion: 0 } },
    messagesHydrated: { 10: true },
  })
  useSettingsStore.setState({
    sidebarCollapsed: true,
    systemSettings: { brandText: 'Private Corp' } as any,
    reasoningEffortFallback: 'high',
  })
  useModelsStore.setState({ models: [{ id: 'gpt-4o' } as any] })
  useWebSearchPreferenceStore.getState().setLastSelection(true)
  usePythonToolPreferenceStore.getState().setLastSelection(true)
  useDeepResearchPreferenceStore.getState().setLastSelection(true)
  useReasoningEffortPreferenceStore.getState().setLastSelection('high')

  window.localStorage.setItem('aichat:stream-completions', '[]')
  window.localStorage.setItem('aichat:custom-request:10', '{"body":"{}"}')
  window.localStorage.setItem('theme', 'dark')
  window.sessionStorage.setItem('aichat:chat-reading-anchor', '{"10":{"messageKey":"k1"}}')
  window.sessionStorage.setItem('kb-selected-10', '[1,2]')
  window.sessionStorage.setItem('battle:active-run-id', '99')
  window.sessionStorage.setItem('battle:last-viewed-run-id', '88')
  window.sessionStorage.setItem('aichat.cot_timeline_level:k1', '{"level":"outline"}')
  window.sessionStorage.setItem('aichat.cot_timeline_steps:k1', '3')
}

describe('account-reset isolation', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  it('clearAccountBrowserStorage removes all account-scoped keys across localStorage and sessionStorage', () => {
    seedAccountState(1)
    clearAccountBrowserStorage()

    expect(window.localStorage.getItem('aichat:stream-completions')).toBeNull()
    expect(window.localStorage.getItem('aichat:custom-request:10')).toBeNull()
    expect(window.localStorage.getItem('theme')).toBe('dark')

    expect(window.sessionStorage.getItem('aichat:chat-reading-anchor')).toBeNull()
    expect(window.sessionStorage.getItem('kb-selected-10')).toBeNull()
    expect(window.sessionStorage.getItem('battle:active-run-id')).toBeNull()
    expect(window.sessionStorage.getItem('battle:last-viewed-run-id')).toBeNull()
    expect(window.sessionStorage.getItem('aichat.cot_timeline_level:k1')).toBeNull()
    expect(window.sessionStorage.getItem('aichat.cot_timeline_steps:k1')).toBeNull()
  })

  it('continues running remaining reset handlers when one handler throws', () => {
    const second = vi.fn()
    const unregBad = registerAccountResetHandler(() => {
      throw new Error('boom')
    })
    const unregGood = registerAccountResetHandler(second)
    try {
      expect(() => runAccountResetHandlers()).not.toThrow()
      expect(second).toHaveBeenCalledTimes(1)
    } finally {
      unregBad()
      unregGood()
    }
  })

  it('resets chat, systemSettings, tool preferences and storage on logout()', async () => {
    seedAccountState(1)
    vi.mocked(authApi.logout).mockResolvedValue(undefined as any)

    await useAuthStore.getState().logout()

    expect(useChatStore.getState().sessions).toEqual([])
    expect(useChatStore.getState().messageMetas).toEqual([])
    expect(useChatStore.getState().messageBodies).toEqual({})
    expect(useSettingsStore.getState().systemSettings).toBeNull()
    expect(useSettingsStore.getState().sidebarCollapsed).toBe(true)
    expect(useModelsStore.getState().models).toEqual([])
    expect(useWebSearchPreferenceStore.getState().lastSelection).toBeNull()
    expect(usePythonToolPreferenceStore.getState().lastSelection).toBeNull()
    expect(useDeepResearchPreferenceStore.getState().lastSelection).toBeNull()
    expect(useReasoningEffortPreferenceStore.getState().lastSelection).toBeNull()
    expect(window.localStorage.getItem('aichat:custom-request:10')).toBeNull()
    expect(window.sessionStorage.getItem('kb-selected-10')).toBeNull()
  })

  it('triggers full reset on confirmedUnauthorized, setActorContext(null), and user.id switch', async () => {
    seedAccountState(1)
    useAuthStore.getState().setActorContext(null)
    expect(useChatStore.getState().sessions).toEqual([])
    expect(useSettingsStore.getState().systemSettings).toBeNull()

    seedAccountState(1)
    useAuthStore.getState().setActorContext({
      actor: { type: 'user', id: 2, username: 'bob', role: 'USER', status: 'ACTIVE', identifier: 'user:2' },
      user: { id: 2, username: 'bob', role: 'USER', status: 'ACTIVE', createdAt: '2026-01-01T00:00:00.000Z' },
      quota: null,
    })
    expect(useChatStore.getState().sessions).toEqual([])
    expect(useWebSearchPreferenceStore.getState().lastSelection).toBeNull()

    seedAccountState(2)
    useAuthStore.getState().setActorContext({
      actor: { type: 'user', id: 2, username: 'bob', role: 'USER', status: 'ACTIVE', identifier: 'user:2' },
      user: { id: 2, username: 'bob', role: 'USER', status: 'ACTIVE', createdAt: '2026-01-01T00:00:00.000Z' },
      quota: null,
    })
    // Same user id refresh should preserve loaded chat data
    expect(useChatStore.getState().sessions).toHaveLength(1)

    vi.mocked(authApi.getActorContext).mockRejectedValueOnce({
      message: 'Unauthorized',
      response: { status: 401 },
      authRefreshOutcome: 'unauthorized',
    })
    await useAuthStore.getState().fetchActor()
    expect(useChatStore.getState().sessions).toEqual([])
    expect(useSettingsStore.getState().systemSettings).toBeNull()
  })

  it('cleans account-scoped storage when the first authenticated context arrives without a previous user', () => {
    // 401 整页刷新后持久化登录态已被移除，内存里没有 prevUserId，但浏览器仍留着上一账号的账号域键。
    useAuthStore.setState({ actor: null, user: null, actorState: 'anonymous' })
    window.localStorage.setItem('aichat:custom-request:10', '{"body":"{}"}')
    window.sessionStorage.setItem('kb-selected-10', '[1,2]')
    window.sessionStorage.setItem('battle:active-run-id', '99')

    useAuthStore.getState().setActorContext({
      actor: { type: 'user', id: 2, username: 'bob', role: 'USER', status: 'ACTIVE', identifier: 'user:2' },
      user: { id: 2, username: 'bob', role: 'USER', status: 'ACTIVE', createdAt: '2026-01-01T00:00:00.000Z' },
      quota: null,
    })

    expect(useAuthStore.getState().user?.id).toBe(2)
    expect(window.localStorage.getItem('aichat:custom-request:10')).toBeNull()
    expect(window.sessionStorage.getItem('kb-selected-10')).toBeNull()
    expect(window.sessionStorage.getItem('battle:active-run-id')).toBeNull()
  })
})
