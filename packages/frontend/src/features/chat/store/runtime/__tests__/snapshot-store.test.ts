import { beforeEach, describe, expect, it, vi } from 'vitest'

const STREAM_SNAPSHOT_STORAGE_KEY = 'aichat:stream-completions'

describe('snapshot-store merge, isolation and quota recovery', () => {
  beforeEach(() => {
    vi.resetModules()
    vi.restoreAllMocks()
    window.localStorage.clear()
    window.sessionStorage.clear()
  })

  it('keeps longer content when a terminal snapshot contains stale truncated content', async () => {
    const store = await import('../snapshot-store')
    const now = Date.now()

    store.persistCompletionSnapshot({
      sessionId: 1,
      messageId: 11,
      clientMessageId: 'c1',
      content: 'Hello World',
      reasoning: '',
      streamStatus: 'streaming',
      completedAt: now,
    })

    store.persistCompletionSnapshot({
      sessionId: 1,
      messageId: 11,
      clientMessageId: 'c1',
      content: 'Hello ',
      reasoning: '',
      streamStatus: 'done',
      completedAt: now + 1,
    })

    const snapshots = store.getSessionCompletionSnapshots(1)
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]?.content).toBe('Hello World')

    const raw = window.localStorage.getItem(STREAM_SNAPSHOT_STORAGE_KEY)
    expect(raw).toBeTruthy()
    const persisted = JSON.parse(raw || '[]')
    expect(persisted[0]?.content).toBe('Hello World')
  })

  it('isolates snapshots by actorKey and ignores legacy entries without actorKey', async () => {
    const { useAuthStore } = await import('@/store/auth-store')
    const store = await import('../snapshot-store')
    const now = Date.now()

    window.localStorage.setItem(
      STREAM_SNAPSHOT_STORAGE_KEY,
      JSON.stringify([
        {
          sessionId: 5,
          messageId: 50,
          clientMessageId: 'legacy',
          content: 'legacy leak',
          reasoning: '',
          completedAt: now,
        },
        {
          actorKey: 'user:1',
          sessionId: 5,
          messageId: 51,
          clientMessageId: 'u1',
          content: 'alice private',
          reasoning: '',
          completedAt: now,
        },
      ]),
    )

    useAuthStore.setState({
      actor: { type: 'user', id: 2, username: 'bob', role: 'USER', status: 'ACTIVE', identifier: 'user:2' },
      user: { id: 2, username: 'bob', role: 'USER', status: 'ACTIVE', createdAt: '2026-01-01T00:00:00.000Z' },
    })
    expect(store.getSessionCompletionSnapshots(5)).toEqual([])

    useAuthStore.setState({
      actor: { type: 'user', id: 1, username: 'alice', role: 'USER', status: 'ACTIVE', identifier: 'user:1' },
      user: { id: 1, username: 'alice', role: 'USER', status: 'ACTIVE', createdAt: '2026-01-01T00:00:00.000Z' },
    })
    const aliceSnapshots = store.getSessionCompletionSnapshots(5)
    expect(aliceSnapshots).toHaveLength(1)
    expect(aliceSnapshots[0]?.content).toBe('alice private')
  })

  it('caps stored snapshots at MAX_SNAPSHOT_ENTRIES keeping newest by updatedAt', async () => {
    const store = await import('../snapshot-store')
    const base = Date.now()

    for (let i = 1; i <= 25; i += 1) {
      store.persistCompletionSnapshot({
        sessionId: i,
        messageId: i * 10,
        clientMessageId: `c-${i}`,
        content: `content-${i}`,
        reasoning: '',
        streamStatus: 'done',
        completedAt: base + i,
        updatedAt: base + i,
      })
    }

    const raw = window.localStorage.getItem(STREAM_SNAPSHOT_STORAGE_KEY)
    const persisted = JSON.parse(raw || '[]') as Array<{ sessionId: number }>
    expect(persisted).toHaveLength(store.MAX_SNAPSHOT_ENTRIES)
    expect(store.getSessionCompletionSnapshots(1)).toHaveLength(0)
    expect(store.getSessionCompletionSnapshots(5)).toHaveLength(0)
    expect(store.getSessionCompletionSnapshots(6)).toHaveLength(1)
    expect(store.getSessionCompletionSnapshots(25)).toHaveLength(1)
  })

  it('evicts oldest snapshots by updatedAt and retries when localStorage throws QuotaExceededError', async () => {
    const store = await import('../snapshot-store')
    const base = Date.now()

    store.persistCompletionSnapshot({
      sessionId: 1,
      messageId: 101,
      clientMessageId: 'old',
      content: 'oldest entry',
      reasoning: '',
      streamStatus: 'done',
      completedAt: base + 100,
      updatedAt: base + 100,
    })

    const originalSetItem = Storage.prototype.setItem
    let failOnce = true
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (this === window.localStorage && key === STREAM_SNAPSHOT_STORAGE_KEY && failOnce) {
        failOnce = false
        const quotaErr = new Error('Quota exceeded')
        quotaErr.name = 'QuotaExceededError'
        throw quotaErr
      }
      return originalSetItem.call(this, key, value)
    })

    store.persistCompletionSnapshot({
      sessionId: 2,
      messageId: 102,
      clientMessageId: 'new',
      content: 'newest entry',
      reasoning: '',
      streamStatus: 'done',
      completedAt: base + 200,
      updatedAt: base + 200,
    })

    expect(setItemSpy).toHaveBeenCalled()
    expect(store.getSessionCompletionSnapshots(1)).toHaveLength(0)
    expect(store.getSessionCompletionSnapshots(2)).toHaveLength(1)
    expect(store.getSessionCompletionSnapshots(2)[0]?.content).toBe('newest entry')
  })
})
