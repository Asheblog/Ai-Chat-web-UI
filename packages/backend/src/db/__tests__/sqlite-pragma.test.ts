import { applySqlitePragmas } from '../index'

describe('SQLite PRAGMA tuning', () => {
  it('applies WAL performance pragmas on non-WSL environments and skips failed optional pragmas gracefully', async () => {
    const queries: string[] = []
    const client = {
      $queryRawUnsafe: jest.fn(async (sql: string) => {
        queries.push(sql)
        if (sql.includes('mmap_size')) {
          throw new Error('mmap not supported')
        }
        return []
      }),
    }

    const res = await applySqlitePragmas(client, { isWsl: false })
    expect(res.journalMode).toBe('WAL')
    expect(queries).toEqual([
      'PRAGMA journal_mode = WAL',
      'PRAGMA busy_timeout = 30000',
      'PRAGMA synchronous = NORMAL',
      'PRAGMA cache_size = -16384',
      'PRAGMA temp_store = MEMORY',
      'PRAGMA mmap_size = 134217728',
    ])
    expect(res.appliedOptional).toEqual([
      'PRAGMA synchronous = NORMAL',
      'PRAGMA cache_size = -16384',
      'PRAGMA temp_store = MEMORY',
    ])
  })

  it('uses DELETE mode without WAL pragmas on WSL environments', async () => {
    const queries: string[] = []
    const client = {
      $queryRawUnsafe: jest.fn(async (sql: string) => {
        queries.push(sql)
        return []
      }),
    }

    const res = await applySqlitePragmas(client, { isWsl: true })
    expect(res.journalMode).toBe('DELETE')
    expect(res.appliedOptional).toEqual([])
    expect(queries).toEqual([
      'PRAGMA journal_mode = DELETE',
      'PRAGMA busy_timeout = 30000',
    ])
  })
})
