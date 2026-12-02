import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { GeneratedImageStorage } from './generated-image-storage'

describe('GeneratedImageStorage cleanup and session deletion', () => {
  let tmpRoot: string

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aichat-gen-img-'))
  })

  afterEach(() => {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  })

  it('removes expired DB records and orphan generated/ files while keeping recent ones', async () => {
    const oldFile = path.join(tmpRoot, 'generated', '2025', '01', '01', '1-2-0-old.png')
    const orphanOldFile = path.join(tmpRoot, 'generated', '2025', '01', '02', 'orphan-old.png')
    const freshFile = path.join(tmpRoot, 'generated', '2026', '12', '01', '1-3-0-fresh.png')
    for (const file of [oldFile, orphanOldFile, freshFile]) {
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, 'img')
    }
    const oldDate = new Date(Date.now() - 40 * 24 * 60 * 60 * 1000)
    fs.utimesSync(oldFile, oldDate, oldDate)
    fs.utimesSync(orphanOldFile, oldDate, oldDate)

    const prisma = {
      generatedImage: {
        findMany: jest.fn().mockResolvedValue([
          { id: 10, storagePath: 'generated/2025/01/01/1-2-0-old.png' },
        ]),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
    } as any

    const storage = new GeneratedImageStorage({ prisma, storageRoot: tmpRoot })
    await storage.cleanupExpired(30)

    expect(fs.existsSync(oldFile)).toBe(false)
    expect(fs.existsSync(orphanOldFile)).toBe(false)
    expect(fs.existsSync(freshFile)).toBe(true)
    expect(prisma.generatedImage.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [10] } } })
  })

  it('skips cleanup when retentionDays is 0', async () => {
    const prisma = {
      generatedImage: {
        findMany: jest.fn(),
        deleteMany: jest.fn(),
      },
    } as any
    const storage = new GeneratedImageStorage({ prisma, storageRoot: tmpRoot })
    await storage.cleanupExpired(0)
    expect(prisma.generatedImage.findMany).not.toHaveBeenCalled()
  })

  it('deletes session generated image files and DB rows in deleteForSessions', async () => {
    const targetFile = path.join(tmpRoot, 'generated', '2026', '12', '02', '7-8-0-u.png')
    fs.mkdirSync(path.dirname(targetFile), { recursive: true })
    fs.writeFileSync(targetFile, 'data')

    const prisma = {
      generatedImage: {
        findMany: jest.fn().mockResolvedValue([
          { id: 77, storagePath: 'generated/2026/12/02/7-8-0-u.png' },
          { id: 78, storagePath: '../outside-escape.png' },
        ]),
        deleteMany: jest.fn().mockResolvedValue({ count: 2 }),
      },
    } as any

    const storage = new GeneratedImageStorage({ prisma, storageRoot: tmpRoot })
    await storage.deleteForSessions([7])

    expect(fs.existsSync(targetFile)).toBe(false)
    expect(prisma.generatedImage.deleteMany).toHaveBeenCalledWith({ where: { id: { in: [77, 78] } } })
  })
})
