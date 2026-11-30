/**
 * Skill 审批等待必须能被 run cancel 及时唤醒：返回 cancelled，不写伪造的 denied/expired。
 */
import { SkillApprovalService } from '../skill-approval-service'

const createPrisma = (row: any) => {
  const findUnique = jest.fn(async () => row)
  const updateMany = jest.fn(async () => ({ count: 1 }))
  const update = jest.fn(async () => ({}))
  const findFirst = jest.fn(async () => null)
  return {
    prisma: { skillApprovalRequest: { findUnique, updateMany, update, findFirst } } as any,
    findUnique,
    updateMany,
  }
}

const pendingRow = () => ({
  status: 'pending',
  expiresAt: new Date(Date.now() + 60_000),
})

describe('SkillApprovalService.waitForDecision cancellation', () => {
  it('returns cancelled without touching the request when the signal is already aborted', async () => {
    const { prisma, findUnique, updateMany } = createPrisma(pendingRow())
    const service = new SkillApprovalService({ prisma })
    const controller = new AbortController()
    controller.abort()

    const decision = await service.waitForDecision({
      requestId: 7,
      timeoutMs: 1000,
      signal: controller.signal,
    })

    expect(decision).toBe('cancelled')
    expect(findUnique).not.toHaveBeenCalled()
    expect(updateMany).not.toHaveBeenCalled()
  })

  it('wakes the poll sleep as soon as the run signal aborts', async () => {
    const { prisma, updateMany } = createPrisma(pendingRow())
    const service = new SkillApprovalService({ prisma })
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 20)

    const startedAt = Date.now()
    const decision = await service.waitForDecision({
      requestId: 7,
      pollIntervalMs: 500,
      timeoutMs: 1000,
      signal: controller.signal,
    })
    const elapsedMs = Date.now() - startedAt

    expect(decision).toBe('cancelled')
    // 中止打断睡眠，而不是等 500ms 轮询或 1000ms 超时
    expect(elapsedMs).toBeLessThan(300)
    // 不伪造 denied/expired
    expect(updateMany).not.toHaveBeenCalled()
  })

  it('still resolves approved when a pending request is approved', async () => {
    const { prisma, updateMany } = createPrisma({ status: 'approved', expiresAt: null })
    const service = new SkillApprovalService({ prisma })

    const decision = await service.waitForDecision({ requestId: 7, timeoutMs: 1000 })

    expect(decision).toBe('approved')
    expect(updateMany).not.toHaveBeenCalled()
  })

  it('still expires a request whose expiresAt has passed', async () => {
    const { prisma, updateMany } = createPrisma({
      status: 'pending',
      expiresAt: new Date(Date.now() - 1000),
    })
    const service = new SkillApprovalService({ prisma })

    const decision = await service.waitForDecision({ requestId: 7, timeoutMs: 1000 })

    expect(decision).toBe('expired')
    expect(updateMany).toHaveBeenCalledWith({
      where: { id: 7, status: 'pending' },
      data: { status: 'expired', decidedAt: expect.any(Date) },
    })
  })
})
