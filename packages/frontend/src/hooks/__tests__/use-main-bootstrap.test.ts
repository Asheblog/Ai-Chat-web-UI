import { beforeEach, describe, expect, it, vi } from 'vitest'
import { renderHook, waitFor } from '@testing-library/react'
import { useMainBootstrap } from '@/hooks/use-main-bootstrap'
import { useAuthStore } from '@/store/auth-store'
import { useChatStore } from '@/store/chat-store'
import { useModelsStore } from '@/store/models-store'
import { useSettingsStore } from '@/store/settings-store'

describe('useMainBootstrap error recovery and user switching', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
    useAuthStore.setState({
      actorState: 'authenticated',
      user: {
        id: 1,
        username: 'alice',
        role: 'USER',
        status: 'ACTIVE',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    })
    useChatStore.setState({ error: null })
    useModelsStore.setState({ error: null })
    useSettingsStore.setState({ error: null })
  })

  it('resets bootstrapped guard when fetchSessions or fetchModels fails via store error so retry is possible', async () => {
    let sessionAttempts = 0
    const fetchSessionsSpy = vi.fn(async () => {
      sessionAttempts += 1
      if (sessionAttempts === 1) {
        useChatStore.setState({ error: 'network timeout' })
      } else {
        useChatStore.setState({ error: null })
      }
    })
    const fetchModelsSpy = vi.fn(async () => {
      useModelsStore.setState({ error: null })
    })
    const fetchSettingsSpy = vi.fn(async () => {
      useSettingsStore.setState({ error: null })
    })

    useChatStore.setState({ fetchSessions: fetchSessionsSpy } as any)
    useModelsStore.setState({ fetchAll: fetchModelsSpy } as any)
    useSettingsStore.setState({ fetchSystemSettings: fetchSettingsSpy } as any)

    const { rerender } = renderHook(({ enabled }) => useMainBootstrap(enabled), {
      initialProps: { enabled: true },
    })

    await waitFor(() => {
      expect(fetchSessionsSpy).toHaveBeenCalledTimes(1)
    })

    // Trigger re-evaluation after transient failure
    rerender({ enabled: false })
    rerender({ enabled: true })

    await waitFor(() => {
      expect(fetchSessionsSpy).toHaveBeenCalledTimes(2)
    })
  })

  it('re-bootstraps when authenticated user.id changes', async () => {
    const fetchSessionsSpy = vi.fn(async () => {
      useChatStore.setState({ error: null })
    })
    const fetchModelsSpy = vi.fn(async () => {
      useModelsStore.setState({ error: null })
    })
    const fetchSettingsSpy = vi.fn(async () => {
      useSettingsStore.setState({ error: null })
    })

    useChatStore.setState({ fetchSessions: fetchSessionsSpy } as any)
    useModelsStore.setState({ fetchAll: fetchModelsSpy } as any)
    useSettingsStore.setState({ fetchSystemSettings: fetchSettingsSpy } as any)

    const { rerender } = renderHook(() => useMainBootstrap(true))
    await waitFor(() => {
      expect(fetchSessionsSpy).toHaveBeenCalledTimes(1)
    })

    useAuthStore.setState({
      user: {
        id: 2,
        username: 'bob',
        role: 'USER',
        status: 'ACTIVE',
        createdAt: '2026-01-01T00:00:00.000Z',
      },
    })
    rerender()

    await waitFor(() => {
      expect(fetchSessionsSpy).toHaveBeenCalledTimes(2)
      expect(fetchModelsSpy).toHaveBeenCalledTimes(2)
    })
  })

  it('removes legacy plaintext auth_saved when the main shell bootstraps', async () => {
    window.localStorage.setItem(
      'auth_saved',
      JSON.stringify({ username: 'alice', password: 'plaintext-secret' }),
    )
    useChatStore.setState({
      fetchSessions: vi.fn(async () => { useChatStore.setState({ error: null }) }),
    } as any)
    useModelsStore.setState({
      fetchAll: vi.fn(async () => { useModelsStore.setState({ error: null }) }),
    } as any)
    useSettingsStore.setState({
      fetchSystemSettings: vi.fn(async () => { useSettingsStore.setState({ error: null }) }),
    } as any)

    renderHook(() => useMainBootstrap(true))

    await waitFor(() => {
      expect(window.localStorage.getItem('auth_saved')).toBeNull()
    })
  })
})
