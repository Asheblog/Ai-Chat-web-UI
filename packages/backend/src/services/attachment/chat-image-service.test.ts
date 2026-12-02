import { promises as fs } from 'node:fs'
import path from 'node:path'
import { ChatImageService } from './chat-image-service'

const createPrisma = (attachments: Array<{ id: number; relativePath: string }> = []) => {
  const prisma = {
    messageAttachment: {
      findMany: jest.fn(async () => attachments),
      deleteMany: jest.fn(async () => ({ count: attachments.length })),
    },
  }
  return prisma as any
}

const DAY_MS = 24 * 60 * 60 * 1000

describe('ChatImageService.cleanupExpired 保留语义', () => {
  afterEach(() => {
    jest.restoreAllMocks()
  })

  it('保留天数为 0 时表示永久保留：不查询、不删除任何附件', async () => {
    const prisma = createPrisma([{ id: 1, relativePath: '2026/01/01/a.png' }])
    const service = new ChatImageService({ prisma, storageRoot: '/tmp/does-not-exist' })

    await service.cleanupExpired(0)

    expect(prisma.messageAttachment.findMany).not.toHaveBeenCalled()
    expect(prisma.messageAttachment.deleteMany).not.toHaveBeenCalled()
  })

  it('保留天数大于 0 时按 cutoff 清理过期附件', async () => {
    const prisma = createPrisma([{ id: 2, relativePath: '2026/01/01/b.png' }])
    const service = new ChatImageService({ prisma, storageRoot: '/tmp/does-not-exist' })

    const before = Date.now()
    await service.cleanupExpired(30)
    const after = Date.now()

    expect(prisma.messageAttachment.findMany).toHaveBeenCalledTimes(1)
    const arg = prisma.messageAttachment.findMany.mock.calls[0][0]
    const cutoffMs = arg.where.message.createdAt.lt.getTime()
    expect(cutoffMs).toBeGreaterThanOrEqual(before - 30 * DAY_MS - 1000)
    expect(cutoffMs).toBeLessThanOrEqual(after - 30 * DAY_MS + 1000)
    expect(prisma.messageAttachment.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [2] } } })
  })

  it('非法保留天数回落到默认天数，而不是当成 0', async () => {
    const prisma = createPrisma([])
    const service = new ChatImageService({ prisma, storageRoot: '/tmp/does-not-exist' })

    await service.cleanupExpired(Number.NaN)

    expect(prisma.messageAttachment.findMany).toHaveBeenCalledTimes(1)
  })

  it('only unlinks files inside the attachment root for expiry and session removal', async () => {
    const root = path.resolve('test-chat-images')
    const unlink = jest.spyOn(fs, 'unlink').mockResolvedValue(undefined)
    const prisma = createPrisma([
      { id: 1, relativePath: 'stored.png' },
      { id: 2, relativePath: '' },
    ])
    const service = new ChatImageService({ prisma, storageRoot: root })

    await service.cleanupExpired(30)
    await service.deleteForSessions([5])

    expect(unlink.mock.calls).toEqual([[path.join(root, 'stored.png')], [path.join(root, 'stored.png')]])
    expect(prisma.messageAttachment.deleteMany).toHaveBeenCalledTimes(2)
  })

  it('并发调用 cleanupExpired 时复用同一在途清理任务并联动清理 generatedImageStorage', async () => {
    let releaseFindMany!: (rows: Array<{ id: number; relativePath: string }>) => void
    const deferred = new Promise<Array<{ id: number; relativePath: string }>>((resolve) => {
      releaseFindMany = resolve
    })
    const prisma = {
      messageAttachment: {
        findMany: jest.fn(() => deferred),
        deleteMany: jest.fn(async () => ({ count: 0 })),
      },
    } as any
    const generatedImageStorage = {
      cleanupExpired: jest.fn(async () => undefined),
    }
    const service = new ChatImageService({
      prisma,
      storageRoot: '/tmp/does-not-exist',
      generatedImageStorage,
    })

    const p1 = service.cleanupExpired(30)
    const p2 = service.cleanupExpired(30)
    await new Promise((r) => setImmediate(r))

    expect(prisma.messageAttachment.findMany).toHaveBeenCalledTimes(1)
    releaseFindMany([])
    await Promise.all([p1, p2])
    expect(generatedImageStorage.cleanupExpired).toHaveBeenCalledTimes(1)
    expect(generatedImageStorage.cleanupExpired).toHaveBeenCalledWith(30)
  })
})
