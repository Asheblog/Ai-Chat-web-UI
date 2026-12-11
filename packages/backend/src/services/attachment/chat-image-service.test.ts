import { promises as fs } from 'node:fs'
import os from 'node:os'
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

describe('ChatImageService.loadImageByRelativePath', () => {
  let storageRoot = ''

  beforeEach(async () => {
    storageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'chat-image-load-'))
  })

  afterEach(async () => {
    await fs.rm(storageRoot, { recursive: true, force: true })
    jest.restoreAllMocks()
  })

  const writeStored = async (relativePath: string, content: Buffer) => {
    const absolute = path.join(storageRoot, relativePath)
    await fs.mkdir(path.dirname(absolute), { recursive: true })
    await fs.writeFile(absolute, content)
    return absolute
  }

  it('loads a stored image with the base64 payload and its mime type', async () => {
    const buffer = Buffer.from('historic-image-bytes')
    await writeStored('2026/02/01/turn-one.png', buffer)
    const service = new ChatImageService({ prisma: createPrisma(), storageRoot })

    const result = await service.loadImageByRelativePath('2026/02/01/turn-one.png')

    expect(result).toEqual({
      status: 'loaded',
      image: { data: buffer.toString('base64'), mime: 'image/png' },
      byteLength: buffer.byteLength,
    })
  })

  it.each([
    ['path traversal', '../escape.png'],
    ['empty path', ''],
    ['posix absolute path', '/etc/passwd'],
  ])('rejects %s as missing instead of reading outside the storage root', async (_label, relativePath) => {
    const service = new ChatImageService({ prisma: createPrisma(), storageRoot })
    const readSpy = jest.spyOn(fs, 'readFile')

    const result = await service.loadImageByRelativePath(relativePath)

    expect(result).toEqual({ status: 'missing' })
    expect(readSpy).not.toHaveBeenCalled()
  })

  it('rejects a native absolute path as missing instead of reading outside the storage root', async () => {
    const service = new ChatImageService({ prisma: createPrisma(), storageRoot })
    const readSpy = jest.spyOn(fs, 'readFile')

    const result = await service.loadImageByRelativePath(path.join(storageRoot, 'stored.png'))

    expect(result).toEqual({ status: 'missing' })
    expect(readSpy).not.toHaveBeenCalled()
  })

  it('reports missing when the stored file has been cleaned up', async () => {
    const service = new ChatImageService({ prisma: createPrisma(), storageRoot })

    const result = await service.loadImageByRelativePath('2026/02/01/gone.png')

    expect(result).toEqual({ status: 'missing' })
  })

  it('reports an empty attachment as missing', async () => {
    await writeStored('empty.png', Buffer.alloc(0))
    const service = new ChatImageService({ prisma: createPrisma(), storageRoot })

    await expect(service.loadImageByRelativePath('empty.png', { maxBytes: 16 }))
      .resolves.toEqual({ status: 'missing' })
  })

  it('rejects an attachment resolving outside the configured root', async () => {
    await writeStored('outside.png', Buffer.from('fixture'))
    const root = path.join(storageRoot, 'root')
    await fs.mkdir(root)
    await fs.symlink(storageRoot, path.join(root, 'linked'), 'junction')
    const service = new ChatImageService({ prisma: createPrisma(), storageRoot: root })

    await expect(service.loadImageByRelativePath('linked/outside.png', { maxBytes: 16 }))
      .resolves.toEqual({ status: 'missing' })
  })

  it('bounds the actual read when a file grows after the size check', async () => {
    const absolute = await writeStored('growing.png', Buffer.from('1234'))
    const handle = await fs.open(absolute, 'r')
    const stat = handle.stat.bind(handle)
    jest.spyOn(handle, 'stat').mockImplementationOnce(async () => {
      const observed = await stat()
      await fs.appendFile(absolute, '5678')
      return observed
    })
    jest.spyOn(fs, 'open').mockResolvedValueOnce(handle)
    const read = jest.spyOn(handle, 'read')
    const readFile = jest.spyOn(handle, 'readFile')
    const close = jest.spyOn(handle, 'close')
    const service = new ChatImageService({ prisma: createPrisma(), storageRoot })

    await expect(service.loadImageByRelativePath('growing.png', { maxBytes: 4 }))
      .resolves.toEqual({ status: 'too_large', byteLength: 8 })
    expect(read.mock.calls).toEqual([[expect.any(Buffer), 0, 4, 0]])
    expect(readFile).not.toHaveBeenCalled()
    expect(close).toHaveBeenCalledTimes(1)
  })

  it('reports too_large from stat without reading the file into memory', async () => {
    const buffer = Buffer.alloc(2048, 7)
    await writeStored('2026/02/01/big.png', buffer)
    const service = new ChatImageService({ prisma: createPrisma(), storageRoot })
    const readSpy = jest.spyOn(fs, 'readFile')

    const result = await service.loadImageByRelativePath('2026/02/01/big.png', { maxBytes: 16 })

    expect(result).toEqual({ status: 'too_large', byteLength: buffer.byteLength })
    expect(readSpy).not.toHaveBeenCalled()
  })

  it('keeps loading when the byte budget is generous enough', async () => {
    const buffer = Buffer.from('small')
    await writeStored('2026/02/01/small.webp', buffer)
    const service = new ChatImageService({ prisma: createPrisma(), storageRoot })

    const result = await service.loadImageByRelativePath('2026/02/01/small.webp', { maxBytes: buffer.byteLength })

    expect(result).toMatchObject({
      status: 'loaded',
      image: { mime: 'image/webp' },
      byteLength: buffer.byteLength,
    })
  })
})
