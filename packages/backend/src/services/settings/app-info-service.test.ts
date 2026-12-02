import { AppInfoService } from './app-info-service'
import { MAX_SYSTEM_PROMPT_LENGTH } from '../../constants/prompt'
import { APP_SEMVER, DEFAULT_APP_VERSION } from '../../constants/version'

describe('AppInfoService', () => {
  const originalAppVersion = process.env.APP_VERSION

  afterEach(() => {
    if (originalAppVersion === undefined) {
      delete process.env.APP_VERSION
    } else {
      process.env.APP_VERSION = originalAppVersion
    }
  })

  it('returns app info with registration enabled', async () => {
    const prisma = {
      systemSetting: {
        findUnique: jest.fn().mockResolvedValue({ value: 'true' }),
      },
    }
    const service = new AppInfoService({ prisma: prisma as any, version: 'v-test' })
    const info = await service.getAppInfo()
    expect(info.mode).toBe('multi')
    expect(info.features.registration).toBe(true)
    expect(info.version).toBe('v-test')
    // 单一事实源：接口暴露的必须是后端真正使用的那个上限，写死成别的数字要在这里红
    expect(info.limits.system_prompt_max_length).toBe(MAX_SYSTEM_PROMPT_LENGTH)
  })

  it('returns restricted mode and default version containing v2.2.0 when APP_VERSION is unset', async () => {
    delete process.env.APP_VERSION
    const prisma = {
      systemSetting: {
        findUnique: jest.fn().mockResolvedValue({ value: 'false' }),
      },
    }
    const service = new AppInfoService({ prisma: prisma as any })
    const info = await service.getAppInfo()
    expect(info.mode).toBe('restricted')
    expect(info.features.registration).toBe(false)
    expect(info.version).toBe(DEFAULT_APP_VERSION)
    expect(info.version).toContain(`v${APP_SEMVER}`)
    expect(info.version).toContain('v2.2.0')
  })

  it('uses trimmed process.env.APP_VERSION when explicit version is omitted', async () => {
    process.env.APP_VERSION = '  v2.2.0 · 2026-12-02 23:50 · deadbeef  '
    const prisma = {
      systemSetting: {
        findUnique: jest.fn().mockResolvedValue({ value: 'true' }),
      },
    }
    const service = new AppInfoService({ prisma: prisma as any })
    const info = await service.getAppInfo()
    expect(info.version).toBe('v2.2.0 · 2026-12-02 23:50 · deadbeef')
  })

  it('falls back to DEFAULT_APP_VERSION when APP_VERSION or explicit version is blank', async () => {
    process.env.APP_VERSION = '   '
    const prisma = {
      systemSetting: {
        findUnique: jest.fn().mockResolvedValue({ value: 'true' }),
      },
    }
    const fromBlankEnv = new AppInfoService({ prisma: prisma as any })
    expect((await fromBlankEnv.getAppInfo()).version).toBe(DEFAULT_APP_VERSION)

    const fromBlankExplicit = new AppInfoService({ prisma: prisma as any, version: '' })
    expect((await fromBlankExplicit.getAppInfo()).version).toBe(DEFAULT_APP_VERSION)
  })
})
