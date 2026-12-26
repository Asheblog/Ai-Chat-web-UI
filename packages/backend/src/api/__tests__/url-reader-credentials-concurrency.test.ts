import type { PrismaClient } from '@prisma/client'
import { createTempPrismaDatabase, type TempPrismaDatabase } from '../../__tests__/helpers/temp-prisma-db'
import { SecretVaultService } from '../../services/secret-vault'
import { saveUrlReaderCredential } from '../../services/settings/url-reader-credentials'

jest.setTimeout(30_000)

describe('URL reader credential real SQLite concurrency', () => {
  let db: TempPrismaDatabase
  let other: PrismaClient
  let vault: SecretVaultService

  beforeAll(async () => {
    // 同步模式和锁等待时间按连接设置；两个单连接客户端仍会争用同一 SQLite 写锁。
    db = createTempPrismaDatabase({ connectionLimit: 1 })
    await db.prisma.$queryRawUnsafe('PRAGMA journal_mode = WAL')
    other = db.createClient()
    for (const client of [db.prisma, other]) {
      await client.$queryRawUnsafe('PRAGMA synchronous = NORMAL')
      // 争锁失败应尽快交给重试，不能让单次 SQLite 等待超过整个测试的时限。
      await client.$queryRawUnsafe('PRAGMA busy_timeout = 500')
    }
    vault = new SecretVaultService({ prisma: db.prisma, masterKey: 'test-only-real-race-master-key' })
  }, 180_000)

  afterAll(async () => {
    try {
      await other?.$disconnect()
    } finally {
      await db?.cleanup()
    }
  })

  test('serializes concurrent first saves and rotations to one reference and one secret', async () => {
    const clients = [db.prisma, other]
    const keys = Array.from({ length: 12 }, (_, index) => `race-key-${index}`)
    const results = await Promise.allSettled(keys.map((key, index) =>
      saveUrlReaderCredential(clients[index % 2], vault, 'jina', key),
    ))
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason
    }
    const setting = await db.prisma.systemSetting.findUnique({ where: { key: 'url_reader_jina_secret_id' } })
    const refs = await db.prisma.secretVault.findMany({ where: { refType: 'url_reader', refId: 'jina' } })
    expect(setting?.value).toMatch(/^\d+$/)
    expect(refs).toHaveLength(1)
    expect(String(refs[0].id)).toBe(setting?.value)
    expect(keys).toContain(vault.decrypt(refs[0].encryptedValue))
  }, 20_000)
})
