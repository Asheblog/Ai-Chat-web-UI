jest.mock('../../db', () => ({
  prisma: {},
}))

jest.mock('../../config/storage', () => {
  const actual = jest.requireActual('../../config/storage')
  return { ...actual, CHAT_IMAGE_BASE_URL: '' }
})

import { SettingsService, type SettingsServiceDeps } from './settings-service'

const buildService = (overrides: Partial<SettingsServiceDeps> = {}) => {
  const prisma = {
    systemSetting: {
      findUnique: jest.fn(),
      findMany: jest.fn(),
      upsert: jest.fn(),
      deleteMany: jest.fn(),
    },
    user: {
      findUnique: jest.fn(),
      update: jest.fn(),
    },
  }

  const getQuotaPolicy = jest.fn(async () => ({
    anonymousDailyQuota: 10,
    anonymousRetentionDays: 5,
    defaultUserDailyQuota: 100,
  }))
  const getBattlePolicy = jest.fn(async () => ({
    allowAnonymous: true,
    allowUsers: true,
    anonymousDailyQuota: 20,
    userDailyQuota: 200,
  }))
  const invalidateQuotaPolicyCache = jest.fn()
  const invalidateBattlePolicyCache = jest.fn()
  const invalidateReasoningMaxOutputTokensDefaultCache = jest.fn()
  const invalidateTaskTraceConfig = jest.fn()
  const syncSharedAnonymousQuota = jest.fn(async () => {})
  const replaceProfileImage = overrides.replaceProfileImage
    ? overrides.replaceProfileImage
    : jest.fn(async () => 'path/avatar.png')

  const service = new SettingsService({
    prisma: prisma as any,
    getQuotaPolicy,
    getBattlePolicy,
    invalidateQuotaPolicyCache,
    invalidateBattlePolicyCache,
    invalidateReasoningMaxOutputTokensDefaultCache,
    invalidateTaskTraceConfig,
    syncSharedAnonymousQuota,
    replaceProfileImage,
    ...overrides,
  })

  return {
    prisma,
    getQuotaPolicy,
    getBattlePolicy,
    invalidateQuotaPolicyCache,
    invalidateBattlePolicyCache,
    invalidateReasoningMaxOutputTokensDefaultCache,
    invalidateTaskTraceConfig,
    syncSharedAnonymousQuota,
    replaceProfileImage,
    service,
  }
}

const adminActor = {
  type: 'user',
  id: 1,
  username: 'admin',
  role: 'ADMIN',
  status: 'ACTIVE',
  identifier: 'user:1',
} as any

describe('SettingsService', () => {
  it('exposes the same knowledge-base policy values as the execution gate', async () => {
    const { service, prisma } = buildService()
    prisma.systemSetting.findMany.mockResolvedValueOnce([
      { key: 'knowledge_base_enabled', value: '1' },
      { key: 'knowledge_base_allow_anonymous', value: 'yes' },
      { key: 'knowledge_base_allow_users', value: 'on' },
    ])
    expect(await service.getSystemSettings(adminActor)).toMatchObject({
      knowledge_base_enabled: true,
      knowledge_base_allow_anonymous: true,
      knowledge_base_allow_users: true,
    })
  })

  it('exposes the effort fallback to signed-in users without changing their composer defaults', async () => {
    const { service, prisma } = buildService()
    prisma.systemSetting.findMany.mockResolvedValueOnce([
      { key: 'openai_reasoning_effort', value: 'max' },
    ])
    const settings = await service.getSystemSettings({ ...adminActor, role: 'USER' })
    expect(settings).toMatchObject({ reasoning_effort_fallback: 'max' })
    expect(settings).not.toHaveProperty('openai_reasoning_effort')
  })

  it('returns the same effective defaults as the chat runtime and exposes installation policy', async () => {
    const { service, prisma } = buildService()
    prisma.systemSetting.findMany.mockResolvedValueOnce([])
    const settings = await service.getSystemSettings(adminActor)
    expect(settings).toMatchObject({
      reasoning_save_to_db: true,
      usage_emit: true,
      provider_initial_grace_ms: 120000,
      provider_reasoning_idle_ms: 300000,
      stream_delta_chunk_size: 1,
      extension_install_tool_enable: true,
    })
  })

  test.each([true, false])('excludes retired connections and models from setup diagnostics (enabled=%s)', async (enable) => {
    const rows = [{ id: 1, provider: 'ollama', enable }, { id: 2, provider: 'azure_openai', enable }]
    const prisma = {
      systemSetting: { findUnique: jest.fn().mockResolvedValue(null) },
      connectionGroup: { findMany: jest.fn(async ({ where }: any) => rows.filter((row) => !where.provider || where.provider.in.includes(row.provider))) },
      modelCatalog: { count: jest.fn().mockResolvedValue(2) },
    }
    const { service } = buildService({ prisma: prisma as any })
    const result = await service.getSetupStatus()
    expect(result.canComplete).toBe(false)
    expect(result.diagnostics).toMatchObject({ totalSystemConnections: 0, enabledSystemConnections: 0, totalModels: 0, chatModels: 0 })
    expect(prisma.modelCatalog.count).not.toHaveBeenCalled()
  })

  test('counts supported connections and scopes setup model counts to their enabled IDs', async () => {
    const rows = [
      { id: 1, provider: 'ollama', enable: false },
      { id: 2, provider: 'openai', enable: true },
      { id: 3, provider: 'google_genai', enable: false },
    ]
    const prisma = {
      systemSetting: { findUnique: jest.fn().mockResolvedValue(null) },
      connectionGroup: { findMany: jest.fn(async ({ where }: any) => rows.filter((row) => !where.provider || where.provider.in.includes(row.provider))) },
      modelCatalog: { count: jest.fn().mockResolvedValue(1) },
    }
    const { service } = buildService({ prisma: prisma as any })
    const result = await service.getSetupStatus()
    expect(result.canComplete).toBe(true)
    expect(result.diagnostics).toMatchObject({ totalSystemConnections: 2, enabledSystemConnections: 1, totalModels: 1, chatModels: 1 })
    for (const [args] of prisma.modelCatalog.count.mock.calls) expect(args.where.connectionGroupId.in).toEqual([2])
  })

  it('caches public branding until invalidated', async () => {
    const { prisma, service } = buildService()
    prisma.systemSetting.findMany.mockResolvedValueOnce([{ key: 'brand_text', value: 'TestBrand' }])
    const first = await service.getBrandingText()
    const second = await service.getBrandingText()
    expect(first).toBe('TestBrand')
    expect(second).toBe('TestBrand')
    expect(prisma.systemSetting.findMany).toHaveBeenCalledTimes(1)
    service.invalidateBrandingCache()
    prisma.systemSetting.findMany.mockResolvedValueOnce([
      { key: 'brand_text', value: 'Another' },
      { key: 'brand_primary', value: '#AABBCC' },
    ])
    const third = await service.getPublicBranding()
    expect(third.brand_text).toBe('Another')
    expect(third.brand_primary).toBe('#AABBCC')
    expect(third.brand_background).toBe('')
  })

  it('persists brand theme colors and clears empty values', async () => {
    const { service, prisma } = buildService()
    await service.updateSystemSettings({
      brand_primary: '#aabbcc',
      brand_background: '',
      brand_surface: null,
    })
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'brand_primary' },
        update: { value: '#AABBCC' },
      }),
    )
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'brand_background' },
        update: { value: '' },
      }),
    )
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'brand_surface' },
        update: { value: '' },
      }),
    )
  })

  it('updates quotas and invalidates caches', async () => {
    const {
      service,
      prisma,
      invalidateQuotaPolicyCache,
      syncSharedAnonymousQuota,
      invalidateReasoningMaxOutputTokensDefaultCache,
    } = buildService()
    await service.updateSystemSettings({
      brand_text: 'NewBrand',
      registration_enabled: true,
      anonymous_daily_quota: 50,
      anonymous_retention_days: 4,
      chat_dynamic_skill_runtime_enabled: true,
      reasoning_max_output_tokens_default: 64000,
      reset_quota_cache: true,
    })
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'brand_text' },
        update: { value: 'NewBrand' },
      }),
    )
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'anonymous_daily_quota' },
        update: { value: '50' },
      }),
    )
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'chat_dynamic_skill_runtime_enabled' },
        update: { value: 'true' },
      }),
    )
    expect(invalidateQuotaPolicyCache).toHaveBeenCalled()
    expect(syncSharedAnonymousQuota).toHaveBeenCalled()
    expect(invalidateReasoningMaxOutputTokensDefaultCache).toHaveBeenCalled()
  })
  it('throws SettingsServiceError when assistant avatar payload invalid', async () => {
    const { service } = buildService({
      replaceProfileImage: jest.fn(async () => {
        throw new Error('invalid data')
      }) as any,
    })
    await expect(
      service.updateSystemSettings({ assistant_avatar: { data: 'xxx', mime: 'image/png' } }),
    ).rejects.toThrow('Invalid assistant avatar payload')
  })

  it('clears the stored assistant avatar and deletes its file through the shared image lifecycle', async () => {
    const { service, prisma, replaceProfileImage } = buildService()
    prisma.systemSetting.findUnique.mockResolvedValue({ key: 'assistant_avatar_path', value: 'profiles/old.png' })
    replaceProfileImage.mockResolvedValueOnce(null)
    await service.updateSystemSettings({ assistant_avatar: null })
    expect(replaceProfileImage).toHaveBeenCalledWith(null, { currentPath: 'profiles/old.png' })
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { key: 'assistant_avatar_path' }, update: { value: '' },
    }))
  })

  it('stores assistant avatar payload with replaceProfileImage', async () => {
    const { service, prisma, replaceProfileImage } = buildService()
    await service.updateSystemSettings({ assistant_avatar: { data: 'xxx', mime: 'image/png' } })

    expect(replaceProfileImage).toHaveBeenCalledWith(
      { data: 'xxx', mime: 'image/png' },
      { currentPath: undefined },
    )
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'assistant_avatar_path' },
        update: { value: 'path/avatar.png' },
      }),
    )
  })

  it('returns a same-origin relative assistant avatar url when no base url is configured', async () => {
    const { service, prisma } = buildService()
    prisma.systemSetting.findMany.mockResolvedValueOnce([
      { key: 'assistant_avatar_path', value: 'profiles/2026/11/14/abc.png' },
    ])

    const settings = await service.getSystemSettings(adminActor)

    expect(settings.assistant_avatar_url).toBe('/chat-images/profiles/2026/11/14/abc.png')
  })

  it('prefixes the configured site base url on assistant avatar url', async () => {
    const { service, prisma } = buildService()
    prisma.systemSetting.findMany.mockResolvedValueOnce([
      { key: 'assistant_avatar_path', value: 'profiles/2026/11/14/abc.png' },
      { key: 'site_base_url', value: 'https://chat.example.com' },
    ])

    const settings = await service.getSystemSettings(adminActor)

    expect(settings.assistant_avatar_url).toBe(
      'https://chat.example.com/chat-images/profiles/2026/11/14/abc.png',
    )
  })

  it('completes a protocol-less site base url so the avatar url stays absolute', async () => {
    const { service, prisma } = buildService()
    prisma.systemSetting.findMany.mockResolvedValueOnce([
      { key: 'assistant_avatar_path', value: 'profiles/2026/11/14/abc.png' },
      { key: 'site_base_url', value: 'chat.example.com' },
    ])

    const settings = await service.getSystemSettings(adminActor)

    expect(settings.assistant_avatar_url).toBe(
      'https://chat.example.com/chat-images/profiles/2026/11/14/abc.png',
    )
  })

  it('reads battle_retention_days with db/env/default fallback', async () => {
    const previous = process.env.BATTLE_RETENTION_DAYS
    process.env.BATTLE_RETENTION_DAYS = '21'
    try {
      const { service, prisma } = buildService()
      prisma.systemSetting.findMany.mockResolvedValueOnce([])

      const first = await service.getSystemSettings(adminActor)
      expect(first.battle_retention_days).toBe(21)

      prisma.systemSetting.findMany.mockResolvedValueOnce([
        { key: 'battle_retention_days', value: '33' },
      ])
      const second = await service.getSystemSettings(adminActor)
      expect(second.battle_retention_days).toBe(33)
    } finally {
      if (typeof previous === 'undefined') {
        delete process.env.BATTLE_RETENTION_DAYS
      } else {
        process.env.BATTLE_RETENTION_DAYS = previous
      }
    }
  })

  it('updates battle_retention_days', async () => {
    const { service, prisma } = buildService()
    await service.updateSystemSettings({ battle_retention_days: 45 })
    expect(prisma.systemSetting.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { key: 'battle_retention_days' },
        update: { value: '45' },
      }),
    )
  })

  it('ignores stale image transcription patches from old clients', async () => {
    const { service, prisma } = buildService()
    await service.updateSystemSettings({ image_transcription_enabled: true, image_transcription_model_id: 'x' })
    expect(prisma.systemSetting.upsert).not.toHaveBeenCalled()
    expect(prisma.systemSetting.upsert).not.toHaveBeenCalledWith(
      expect.objectContaining({ where: { key: 'image_transcription_enabled' } }),
    )
  })

  it('invalidates caches only after writes complete and covers site_base_url, all TaskTrace keys, context/completion limits, and mcp_global_enabled', async () => {
    const events: string[] = []
    const invalidateSiteBaseUrlCache = jest.fn(() => {
      events.push('invalidate:site_base_url')
    })
    const invalidateSystemContextTokenLimitCache = jest.fn(() => {
      events.push('invalidate:context_limit')
    })
    const invalidateContextWindowCache = jest.fn(() => {
      events.push('invalidate:context_window')
    })
    const invalidateCompletionLimitCache = jest.fn(() => {
      events.push('invalidate:completion_limit')
    })
    const invalidateMcpGlobalEnabledCache = jest.fn(() => {
      events.push('invalidate:mcp_global')
    })
    const invalidateTaskTraceConfig = jest.fn(() => {
      events.push('invalidate:task_trace')
    })
    const invalidateQuotaPolicyCache = jest.fn(() => {
      events.push('invalidate:quota')
    })
    const invalidateBattlePolicyCache = jest.fn(() => {
      events.push('invalidate:battle')
    })
    const invalidateReasoningMaxOutputTokensDefaultCache = jest.fn(() => {
      events.push('invalidate:reasoning_max_tokens')
    })
    const invalidateModelAccessDefaultsCache = jest.fn(() => {
      events.push('invalidate:model_access')
    })

    const { service, prisma } = buildService({
      invalidateSiteBaseUrlCache,
      invalidateSystemContextTokenLimitCache,
      invalidateContextWindowCache,
      invalidateCompletionLimitCache,
      invalidateMcpGlobalEnabledCache,
      invalidateTaskTraceConfig,
      invalidateQuotaPolicyCache,
      invalidateBattlePolicyCache,
      invalidateReasoningMaxOutputTokensDefaultCache,
      invalidateModelAccessDefaultsCache,
    })

    prisma.systemSetting.upsert.mockImplementation(async ({ where }: any) => {
      await Promise.resolve()
      events.push(`write:${where.key}`)
      return {}
    })

    await service.updateSystemSettings({
      brand_text: 'RaceFree',
      site_base_url: 'https://new.example.com',
      mcp_global_enabled: false,
      anonymous_daily_quota: 42,
      battle_user_daily_quota: 88,
      model_access_default_user: 'deny',
      reasoning_max_output_tokens_default: 4096,
      context_token_limit: 64000,
      task_trace_retention_days: 14,
    })

    const lastWriteIdx = events.reduce((max, evt, idx) => (evt.startsWith('write:') ? idx : max), -1)
    const firstInvalidateIdx = events.findIndex((evt) => evt.startsWith('invalidate:'))
    expect(lastWriteIdx).toBeGreaterThan(-1)
    expect(firstInvalidateIdx).toBeGreaterThan(lastWriteIdx)

    expect(invalidateSiteBaseUrlCache).toHaveBeenCalledTimes(1)
    expect(invalidateMcpGlobalEnabledCache).toHaveBeenCalledTimes(1)
    expect(invalidateTaskTraceConfig).toHaveBeenCalledTimes(1)
    expect(invalidateSystemContextTokenLimitCache).toHaveBeenCalledTimes(1)
    expect(invalidateContextWindowCache).toHaveBeenCalledWith()
    expect(invalidateReasoningMaxOutputTokensDefaultCache).toHaveBeenCalledTimes(1)
    expect(invalidateCompletionLimitCache).toHaveBeenCalledWith()
    expect(invalidateQuotaPolicyCache).toHaveBeenCalledTimes(1)
    expect(invalidateBattlePolicyCache).toHaveBeenCalledTimes(1)
    expect(invalidateModelAccessDefaultsCache).toHaveBeenCalledTimes(1)
  })

  it('does not invalidate caches if a DB write rejects', async () => {
    const invalidateSiteBaseUrlCache = jest.fn()
    const invalidateQuotaPolicyCache = jest.fn()
    const { service, prisma } = buildService({
      invalidateSiteBaseUrlCache,
      invalidateQuotaPolicyCache,
    })
    prisma.systemSetting.upsert.mockRejectedValueOnce(new Error('SQLITE_BUSY'))

    await expect(
      service.updateSystemSettings({
        site_base_url: 'https://fail.example.com',
        anonymous_daily_quota: 99,
      }),
    ).rejects.toThrow('SQLITE_BUSY')

    expect(invalidateSiteBaseUrlCache).not.toHaveBeenCalled()
    expect(invalidateQuotaPolicyCache).not.toHaveBeenCalled()
  })
})
