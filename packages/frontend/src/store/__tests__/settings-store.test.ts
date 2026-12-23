import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@/features/settings/api', () => ({
  getSystemSettings: vi.fn(),
  getPublicBranding: vi.fn(),
  updateSystemSettings: vi.fn(),
}))

const STORAGE_KEY = 'settings-storage'

const writeLegacySnapshot = (state: Record<string, unknown>) => {
  window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ state, version: 0 }))
}

describe('settings-store persist 迁移', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    window.localStorage.clear()
  })

  it('rehydrate 剥掉已迁到账号的上下文开关，保留 sidebarCollapsed', async () => {
    const { useSettingsStore } = await import('@/store/settings-store')
    useSettingsStore.setState({ sidebarCollapsed: false })
    writeLegacySnapshot({
      contextEnabled: false,
      newConversationContextEnabled: true,
      sidebarCollapsed: true,
    })

    await useSettingsStore.persist.rehydrate()

    const state = useSettingsStore.getState() as unknown as Record<string, unknown>
    expect(state.sidebarCollapsed).toBe(true)
    expect(Object.prototype.hasOwnProperty.call(state, 'contextEnabled')).toBe(false)
    expect(Object.prototype.hasOwnProperty.call(state, 'newConversationContextEnabled')).toBe(false)
  })

  it('保存失败向调用方报错并保留有效设置', async () => {
    const api = await import('@/features/settings/api')
    const { useSettingsStore } = await import('@/store/settings-store')
    const current = { brandText: '当前站点', allowRegistration: false }
    useSettingsStore.setState({ systemSettings: current, error: null })
    vi.mocked(api.updateSystemSettings).mockRejectedValueOnce({
      response: { data: { error: '品牌名称不能为空' } },
    })

    await expect(useSettingsStore.getState().updateSystemSettings({ brandText: '' }))
      .rejects.toThrow('品牌名称不能为空')

    expect(useSettingsStore.getState().systemSettings).toEqual(current)
    expect(useSettingsStore.getState().error).toBe('品牌名称不能为空')
    expect(useSettingsStore.getState().isLoading).toBe(false)
  })

  it('保留已保存但回读失败的错误类型，不猜测当前密钥状态', async () => {
    const { SystemSettingsRefreshError } = await import('@/api/settings')
    const api = await import('@/features/settings/api')
    const { useSettingsStore } = await import('@/store/settings-store')
    const current = { allowRegistration: false, urlReaderHasJinaApiKey: true }
    useSettingsStore.setState({ systemSettings: current, error: null })
    const error = new SystemSettingsRefreshError(new Error('读取失败'))
    vi.mocked(api.updateSystemSettings).mockRejectedValueOnce(error)

    await expect(useSettingsStore.getState().updateSystemSettings({ urlReaderJinaApiKey: '' })).rejects.toBe(error)
    expect(useSettingsStore.getState().systemSettings).toEqual(current)
    expect(useSettingsStore.getState().isLoading).toBe(false)
  })

  it('persist 落 assistantAvatarUrl，systemSettings 不落盘', async () => {
    const { useSettingsStore } = await import('@/store/settings-store')
    const avatarUrl = '/chat-images/profiles/2026/11/14/a.png'
    useSettingsStore.setState({ assistantAvatarUrl: avatarUrl })
    useSettingsStore.setState({
      systemSettings: { assistantAvatarUrl: avatarUrl } as never,
    })

    const raw = JSON.parse(window.localStorage.getItem(STORAGE_KEY) || '{}')

    expect(raw.state.assistantAvatarUrl).toBe(avatarUrl)
    expect(raw.state.systemSettings).toBeUndefined()
  })

  it('rehydrate 恢复 assistantAvatarUrl，首帧就有可用 src', async () => {
    const { useSettingsStore } = await import('@/store/settings-store')
    const avatarUrl = '/chat-images/profiles/2026/11/14/b.png'
    useSettingsStore.setState({ assistantAvatarUrl: null })
    window.localStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ state: { sidebarCollapsed: false, assistantAvatarUrl: avatarUrl }, version: 2 }),
    )

    await useSettingsStore.persist.rehydrate()

    expect(useSettingsStore.getState().assistantAvatarUrl).toBe(avatarUrl)
  })

  it('fetchSystemSettings 写入 assistantAvatarUrl，清空时归零', async () => {
    const api = await import('@/features/settings/api')
    const { useSettingsStore } = await import('@/store/settings-store')
    const avatarUrl = '/chat-images/profiles/2026/11/14/c.png'

    vi.mocked(api.getSystemSettings).mockResolvedValueOnce({
      data: { assistantAvatarUrl: avatarUrl },
    } as never)
    await useSettingsStore.getState().fetchSystemSettings()
    expect(useSettingsStore.getState().assistantAvatarUrl).toBe(avatarUrl)

    vi.mocked(api.getSystemSettings).mockResolvedValueOnce({
      data: { assistantAvatarUrl: null },
    } as never)
    await useSettingsStore.getState().fetchSystemSettings()
    expect(useSettingsStore.getState().assistantAvatarUrl).toBeNull()
  })
})
