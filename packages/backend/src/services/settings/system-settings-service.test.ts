import { SystemSettingsService } from './system-settings-service'

const service = (record: { value: string } | null) =>
  new SystemSettingsService({
    prisma: {
      systemSetting: {
        findUnique: jest.fn().mockResolvedValue(record),
      },
    } as any,
  })

describe('SystemSettingsService.getReasoningMaxOutputTokensDefault', () => {
  const original = process.env.REASONING_MAX_OUTPUT_TOKENS_DEFAULT

  afterEach(() => {
    if (original === undefined) delete process.env.REASONING_MAX_OUTPUT_TOKENS_DEFAULT
    else process.env.REASONING_MAX_OUTPUT_TOKENS_DEFAULT = original
  })

  it('returns 0 (auto) when nothing is configured', async () => {
    delete process.env.REASONING_MAX_OUTPUT_TOKENS_DEFAULT
    expect(await service(null).getReasoningMaxOutputTokensDefault()).toBe(0)
  })

  it('keeps an explicit value', async () => {
    expect(await service({ value: '32000' }).getReasoningMaxOutputTokensDefault()).toBe(32000)
  })

  it('falls back to auto instead of a hardcoded ceiling', async () => {
    expect(await service({ value: '0' }).getReasoningMaxOutputTokensDefault()).toBe(0)
  })
})

describe('SystemSettingsService siteBaseUrl & mcpGlobalEnabled caches', () => {
  it('caches siteBaseUrl for 60s and clears on invalidateSiteBaseUrlCache', async () => {
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ value: 'https://one.example.com' })
      .mockResolvedValueOnce({ value: 'https://two.example.com' })
    const svc = new SystemSettingsService({
      prisma: { systemSetting: { findUnique } } as any,
    })

    svc.invalidateSiteBaseUrlCache()
    expect(await svc.getSiteBaseUrl()).toBe('https://one.example.com')
    expect(await svc.getSiteBaseUrl()).toBe('https://one.example.com')
    expect(findUnique).toHaveBeenCalledTimes(1)

    svc.invalidateSiteBaseUrlCache()
    expect(await svc.getSiteBaseUrl()).toBe('https://two.example.com')
    expect(findUnique).toHaveBeenCalledTimes(2)
  })

  it('caches mcp_global_enabled for 30s and clears on invalidateMcpGlobalEnabledCache', async () => {
    const findUnique = jest
      .fn()
      .mockResolvedValueOnce({ value: 'false' })
      .mockResolvedValueOnce({ value: 'true' })
    const svc = new SystemSettingsService({
      prisma: { systemSetting: { findUnique } } as any,
    })

    expect(await svc.isMcpGlobalEnabled()).toBe(false)
    expect(await svc.isMcpGlobalEnabled()).toBe(false)
    expect(findUnique).toHaveBeenCalledTimes(1)

    svc.invalidateMcpGlobalEnabledCache()
    expect(await svc.isMcpGlobalEnabled()).toBe(true)
    expect(findUnique).toHaveBeenCalledTimes(2)
  })
})
