jest.mock('../../db', () => ({ prisma: {} }))

import { SecretVaultService } from '../secret-vault'
import { SettingsService } from './settings-service'
import { resolveUrlReaderCredentials } from './url-reader-credentials'

const createFixture = () => {
  const settings = new Map<string, string>()
  const secrets = new Map<number, any>()
  const prisma: any = {
    systemSetting: {
      findUnique: jest.fn(async ({ where }: any) =>
        settings.has(where.key) ? { key: where.key, value: settings.get(where.key) } : null,
      ),
      findMany: jest.fn(async () => [...settings].map(([key, value]) => ({ key, value }))),
      upsert: jest.fn(async ({ where, create, update }: any) => {
        settings.set(where.key, settings.has(where.key) ? update.value : create.value)
      }),
    },
    secretVault: {
      findUnique: jest.fn(async ({ where }: any) => secrets.get(where.id) ?? null),
      create: jest.fn(async ({ data }: any) => {
        const row = { id: secrets.size + 1, createdAt: new Date(), updatedAt: new Date(), ...data }
        secrets.set(row.id, row)
        return row
      }),
      update: jest.fn(async ({ where, data }: any) => {
        const row = { ...secrets.get(where.id), ...data }
        secrets.set(where.id, row)
        return row
      }),
      delete: jest.fn(async ({ where }: any) => {
        secrets.delete(where.id)
      }),
    },
    $transaction: jest.fn(async (callback: any) => callback(prisma)),
  }
  const vault = new SecretVaultService({ prisma, masterKey: 'test-only-url-reader-master-key' })
  const service = new SettingsService({
    prisma,
    secretVault: vault,
    getQuotaPolicy: jest.fn(async () => ({
      anonymousDailyQuota: 1,
      anonymousRetentionDays: 1,
      defaultUserDailyQuota: 1,
    })),
    getBattlePolicy: jest.fn(async () => ({
      allowAnonymous: false,
      allowUsers: true,
      anonymousDailyQuota: 1,
      userDailyQuota: 1,
    })),
  })
  return { settings, secrets, prisma, vault, service }
}

describe('URL reader encrypted credentials', () => {
  test('encrypts, rotates, clears and resolves youtube/supadata/jina keys without storing plaintext', async () => {
    const { service, settings, secrets, vault } = createFixture()
    await service.updateSystemSettings({
      url_reader_youtube_api_key: ' yt-secret ',
      url_reader_supadata_api_key: ' supadata-secret ',
      url_reader_jina_api_key: ' jina-secret ',
      url_reader_supadata_allow_auto: true,
      url_reader_jina_fallback_enable: true,
    })

    expect(settings.has('url_reader_youtube_api_key')).toBe(false)
    expect(settings.has('url_reader_supadata_api_key')).toBe(false)
    expect(settings.has('url_reader_jina_api_key')).toBe(false)
    expect(secrets.size).toBe(3)
    for (const row of secrets.values()) {
      expect(row.refType).toBe('url_reader')
    }

    const resolved = await resolveUrlReaderCredentials(Object.fromEntries(settings), vault, {})
    expect(resolved.url_reader_youtube_api_key).toBe('yt-secret')
    expect(resolved.url_reader_supadata_api_key).toBe('supadata-secret')
    expect(resolved.url_reader_jina_api_key).toBe('jina-secret')

    // clear jina only
    await service.updateSystemSettings({ url_reader_jina_api_key: '' })
    expect(settings.get('url_reader_jina_secret_id')).toBe('')
    expect(secrets.size).toBe(2)

    // reads expose availability flags to both roles, never raw keys
    for (const role of ['ADMIN', 'USER'] as const) {
      const result = await service.getSystemSettings({ type: 'user', role, identifier: 'user:1' } as any)
      expect(result).toMatchObject({
        url_reader_has_youtube_api_key: true,
        url_reader_has_supadata_api_key: true,
        url_reader_has_jina_api_key: false,
        url_reader_supadata_allow_auto: true,
        url_reader_jina_fallback_enable: true,
      })
      expect(result).not.toHaveProperty('url_reader_youtube_api_key')
      expect(JSON.stringify(result)).not.toContain('yt-secret')
    }
  })

  test('falls back to env vars and isolates broken foreign vault references', async () => {
    const { vault, secrets } = createFixture()
    const fromEnv = await resolveUrlReaderCredentials({}, vault, {
      URL_READER_YOUTUBE_API_KEY: 'env-yt',
      SUPADATA_API_KEY: 'env-supadata',
      JINA_API_KEY: 'env-jina',
    })
    expect(fromEnv.url_reader_youtube_api_key).toBe('env-yt')
    expect(fromEnv.url_reader_supadata_api_key).toBe('env-supadata')
    expect(fromEnv.url_reader_jina_api_key).toBe('env-jina')

    secrets.set(9, {
      id: 9,
      scope: 'user',
      scopeId: '1',
      kind: 'api_key',
      refType: 'connection',
      refId: '9',
      encryptedValue: vault.encrypt('foreign-key'),
    })
    const broken = await resolveUrlReaderCredentials(
      { url_reader_youtube_secret_id: '9', keep: '1' },
      vault,
      { URL_READER_YOUTUBE_API_KEY: 'env-fallback-should-not-leak' },
    )
    expect(broken.url_reader_youtube_api_key).toBe('')
    expect(broken.keep).toBe('1')
  })
})
