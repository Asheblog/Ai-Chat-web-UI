import type { PrismaClient } from '@prisma/client'
import { PrismaClient as PrismaClientCtor } from '@prisma/client'
import { createTempPrismaDatabase, type TempPrismaDatabase } from '../../__tests__/helpers/temp-prisma-db'
import { SecretVaultService } from '../../services/secret-vault'
import { saveUrlReaderCredential, URL_READER_TX_OPTIONS } from '../../services/settings/url-reader-credentials'

jest.setTimeout(30_000)

describe('URL reader credential real SQLite concurrency', () => {
  let db: TempPrismaDatabase
  let other: PrismaClient
  let vault: SecretVaultService

  beforeAll(async () => {
    db = createTempPrismaDatabase()
    const rows = await db.prisma.$queryRawUnsafe<Array<{ file: string }>>('PRAGMA database_list')
    const dbUrl = `file:${String(rows[0].file).split('\\').join('/')}`
    other = new PrismaClientCtor({
      datasources: { db: { url: `${dbUrl}?connection_limit=1` } },
      transactionOptions: { maxWait: 15_000, timeout: 30_000 },
    })
    await db.prisma.$queryRawUnsafe('PRAGMA journal_mode = WAL')
    await db.prisma.$queryRawUnsafe('PRAGMA synchronous = NORMAL')
    await db.prisma.$queryRawUnsafe('PRAGMA busy_timeout = 30000')
    await other.$queryRawUnsafe('PRAGMA synchronous = NORMAL')
    await other.$queryRawUnsafe('PRAGMA busy_timeout = 30000')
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
    expect(URL_READER_TX_OPTIONS).toEqual({ maxWait: 10_000, timeout: 15_000 })
    const clients = [db.prisma, other]
    await Promise.all(Array.from({ length: 12 }, (_, index) =>
      saveUrlReaderCredential(clients[index % 2], vault, 'jina', `race-key-${index}`),
    ))
    const setting = await db.prisma.systemSetting.findUnique({ where: { key: 'url_reader_jina_secret_id' } })
    const refs = await db.prisma.secretVault.findMany({ where: { refType: 'url_reader', refId: 'jina' } })
    expect(setting?.value).toMatch(/^\d+$/)
    expect(refs).toHaveLength(1)
    expect(String(refs[0].id)).toBe(setting?.value)
  }, 20_000)
})
