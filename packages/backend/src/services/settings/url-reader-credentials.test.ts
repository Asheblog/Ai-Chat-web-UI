jest.mock('../../db', () => ({ prisma: {} }))

import { Prisma } from '@prisma/client'
import { SecretVaultService } from '../secret-vault'
import { SettingsService } from './settings-service'
import { resolveUrlReaderCredentials, saveUrlReaderCredential } from './url-reader-credentials'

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

  test('rotates in place, clears only the selected provider, and leaves the encrypted reference intact', async () => {
    const { service, settings, secrets, vault } = createFixture()
    await service.updateSystemSettings({
      url_reader_youtube_api_key: 'first-youtube',
      url_reader_jina_api_key: 'first-jina',
    })
    const youtubeId = Number(settings.get('url_reader_youtube_secret_id'))
    const jinaId = Number(settings.get('url_reader_jina_secret_id'))
    await service.updateSystemSettings({ url_reader_youtube_api_key: 'rotated-youtube' })
    expect(settings.get('url_reader_youtube_secret_id')).toBe(String(youtubeId))
    expect(secrets.size).toBe(2)
    expect(vault.decrypt(secrets.get(youtubeId).encryptedValue)).toBe('rotated-youtube')
    expect(secrets.get(youtubeId).encryptedValue).not.toContain('rotated-youtube')
    await service.updateSystemSettings({ url_reader_youtube_api_key: '' })
    expect(settings.get('url_reader_youtube_secret_id')).toBe('')
    expect(secrets.has(youtubeId)).toBe(false)
    expect(secrets.has(jinaId)).toBe(true)
    expect(vault.decrypt(secrets.get(jinaId).encryptedValue)).toBe('first-jina')
  })

  test.each(['99', 'invalid'])('replaces a broken reference %p without touching foreign secrets', async reference => {
    const { service, settings, secrets, vault } = createFixture()
    const foreign = {
      id: 9,
      scope: 'user',
      scopeId: '1',
      kind: 'api_key',
      refType: 'connection',
      refId: '9',
      encryptedValue: vault.encrypt('foreign-model-key'),
    }
    secrets.set(9, foreign)
    settings.set('url_reader_supadata_secret_id', reference)
    await service.updateSystemSettings({ url_reader_supadata_api_key: 'replacement-key' })
    const newId = Number(settings.get('url_reader_supadata_secret_id'))
    expect(newId).toBeGreaterThan(0)
    expect(newId).not.toBe(9)
    expect(vault.decrypt(secrets.get(newId).encryptedValue)).toBe('replacement-key')
    expect(secrets.get(9)).toEqual(foreign)
  })

  test('clearing a foreign reference never deletes that secret', async () => {
    const { service, settings, secrets, vault } = createFixture()
    const foreign = {
      id: 9,
      scope: 'user',
      scopeId: '1',
      kind: 'api_key',
      refType: 'connection',
      refId: '9',
      encryptedValue: vault.encrypt('foreign-model-key'),
    }
    secrets.set(9, foreign)
    settings.set('url_reader_jina_secret_id', '9')
    await service.updateSystemSettings({ url_reader_jina_api_key: '' })
    expect(settings.get('url_reader_jina_secret_id')).toBe('')
    expect(secrets.get(9)).toEqual(foreign)
  })

  test('saving empty on a fresh database creates the setting with an empty reference', async () => {
    const { settings, secrets, prisma, vault } = createFixture()
    await saveUrlReaderCredential(prisma, vault, 'youtube', '   ')
    expect(settings.get('url_reader_youtube_secret_id')).toBe('')
    expect(secrets.size).toBe(0)
  })

  const prismaError = (code: string, message: string, meta?: Record<string, unknown>) =>
    new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: Prisma.prismaVersion.client, meta })

  test.each([
    prismaError('P1008', 'Operations timed out', {
      time: 'N/A',
      context: 'The database failed to respond to a query within the configured timeout — see https://pris.ly/d/sqlite-connector for more details. Database: test.db',
    }),
    prismaError('P2034', 'Transaction failed due to a write conflict or a deadlock'),
    new Error('SQLITE_BUSY: database is locked'),
  ])('retries a transient write conflict: %s', async error => {
    const { settings, prisma, vault } = createFixture()
    prisma.$transaction.mockRejectedValueOnce(error)

    await saveUrlReaderCredential(prisma, vault, 'jina', 'retry-key')
    expect(prisma.$transaction).toHaveBeenCalledTimes(2)
    expect(settings.get('url_reader_jina_secret_id')).toMatch(/^\d+$/)
  })

  test.each([
    new Error('unexpected failure'),
    prismaError('P2028', 'Transaction API error: Transaction already closed: expired transaction'),
    prismaError('P2028', 'Transaction API error: Unable to start a transaction in the given time.'),
    prismaError('P1008', 'Operations timed out', { time: '1000', context: 'unrelated timeout' }),
  ])('propagates a non-lock failure without retrying: %s', async error => {
    const { prisma, vault } = createFixture()
    prisma.$transaction.mockRejectedValueOnce(error)

    await expect(saveUrlReaderCredential(prisma, vault, 'youtube', 'key')).rejects.toBe(error)
    expect(prisma.$transaction).toHaveBeenCalledTimes(1)
  })
})
