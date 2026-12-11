import { Prisma } from '@prisma/client'
import { loadPreStreamHistorySnapshot } from '../request-context'

const buildPrisma = () => ({
  message: {
    findMany: jest.fn(),
  },
  messageGroup: {
    findMany: jest.fn(async () => []),
  },
})

describe('loadPreStreamHistorySnapshot', () => {
  it('selects attachment relative paths so multi-turn image replay has data', async () => {
    const prisma = buildPrisma()
    prisma.message.findMany.mockResolvedValue([
      {
        id: 7,
        role: 'user',
        content: '这张图里是什么？',
        createdAt: new Date('2026-02-01T10:00:00Z'),
        messageGroupId: null,
        attachments: [{ relativePath: '2026/02/01/turn-one.png' }],
      },
    ])

    const snapshot = await loadPreStreamHistorySnapshot(prisma as any, { sessionId: 3 })

    expect(prisma.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({
          id: true,
          role: true,
          content: true,
          createdAt: true,
          messageGroupId: true,
          attachments: {
            select: { relativePath: true },
            orderBy: { id: 'asc' },
          },
        }),
      }),
    )
    expect(snapshot.messages[0].attachments).toEqual([
      { relativePath: '2026/02/01/turn-one.png' },
    ])
  })

  it('falls back to a snapshot without attachments when the table is missing', async () => {
    const prisma = buildPrisma()
    const missingTable = new Prisma.PrismaClientKnownRequestError(
      'The table `main.message_attachments` does not exist in the current database.',
      { code: 'P2021', clientVersion: '5.22.0', meta: { table: 'main.message_attachments' } },
    )
    prisma.message.findMany
      .mockRejectedValueOnce(missingTable)
      .mockResolvedValueOnce([
        {
          id: 8,
          role: 'user',
          content: '旧库',
          createdAt: new Date('2026-02-01T10:02:00Z'),
          messageGroupId: null,
        },
      ])

    const snapshot = await loadPreStreamHistorySnapshot(prisma as any, { sessionId: 3 })

    expect(prisma.message.findMany).toHaveBeenCalledTimes(2)
    const fallbackSelect = prisma.message.findMany.mock.calls[1][0].select
    expect(fallbackSelect.attachments).toBeUndefined()
    expect(snapshot.messages).toHaveLength(1)
    expect(snapshot.messages[0].content).toBe('旧库')
  })

  it('propagates unrelated database errors instead of hiding them', async () => {
    const prisma = buildPrisma()
    prisma.message.findMany.mockRejectedValue(new Error('db down'))

    await expect(
      loadPreStreamHistorySnapshot(prisma as any, { sessionId: 3 }),
    ).rejects.toThrow('db down')
    expect(prisma.message.findMany).toHaveBeenCalledTimes(1)
  })
})
