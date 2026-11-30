import { prisma as defaultPrisma } from '../../db'

export interface SkillApprovalServiceDeps {
  prisma?: typeof defaultPrisma
}

export interface CreateApprovalRequestInput {
  skillId: number
  versionId?: number | null
  bindingId?: number | null
  sessionId?: number | null
  battleRunId?: number | null
  messageId?: number | null
  toolName: string
  toolCallId?: string | null
  reason?: string | null
  requestPayloadJson?: string
  requestedByActor: string
  expiresInMs?: number
}

/** 可取消的轮询等待：返回 true 表示等待被中止。 */
const waitForPollInterval = (ms: number, signal?: AbortSignal): Promise<boolean> =>
  new Promise<boolean>((resolve) => {
    if (!signal) {
      setTimeout(() => resolve(false), ms)
      return
    }
    if (signal.aborted) {
      resolve(true)
      return
    }
    let timer: ReturnType<typeof setTimeout> | null = null
    const onAbort = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      resolve(true)
    }
    timer = setTimeout(() => {
      timer = null
      signal.removeEventListener('abort', onAbort)
      resolve(false)
    }, ms)
    signal.addEventListener('abort', onAbort, { once: true })
  })

export class SkillApprovalService {
  private prisma: typeof defaultPrisma

  constructor(deps: SkillApprovalServiceDeps = {}) {
    this.prisma = deps.prisma ?? defaultPrisma
  }

  async createRequest(input: CreateApprovalRequestInput) {
    const expiresInMs = Math.max(5_000, input.expiresInMs ?? 90_000)
    const expiresAt = new Date(Date.now() + expiresInMs)
    return (this.prisma as any).skillApprovalRequest.create({
      data: {
        skillId: input.skillId,
        versionId: input.versionId ?? null,
        bindingId: input.bindingId ?? null,
        sessionId: input.sessionId ?? null,
        battleRunId: input.battleRunId ?? null,
        messageId: input.messageId ?? null,
        toolName: input.toolName,
        toolCallId: input.toolCallId ?? null,
        reason: input.reason ?? null,
        requestPayloadJson: input.requestPayloadJson ?? '{}',
        requestedByActor: input.requestedByActor,
        status: 'pending',
        expiresAt,
      },
    })
  }

  async respondApproval(input: {
    requestId: number
    approved: boolean
    decidedByUserId: number
    note?: string
  }) {
    const now = new Date()
    return (this.prisma as any).skillApprovalRequest.update({
      where: { id: input.requestId },
      data: {
        status: input.approved ? 'approved' : 'denied',
        decidedAt: now,
        decidedByUserId: input.decidedByUserId,
        decisionNote: input.note ?? null,
      },
    })
  }

  async markExpiredPendingRequests() {
    const now = new Date()
    await (this.prisma as any).skillApprovalRequest.updateMany({
      where: {
        status: 'pending',
        expiresAt: { not: null, lte: now },
      },
      data: {
        status: 'expired',
        decidedAt: now,
      },
    })
  }

  async hasSessionApprovedSkill(sessionId: number, skillId: number): Promise<boolean> {
    const record = await (this.prisma as any).skillApprovalRequest.findFirst({
      where: {
        sessionId,
        skillId,
        status: 'approved',
      },
      select: { id: true },
      orderBy: { decidedAt: 'desc' },
    })
    return Boolean(record)
  }

  /**
   * 等待审批决定。
   *
   * `signal` 是 run 级取消信号（SSE 断连不会触发）：中止时立即返回
   * `cancelled`，既不伪造 approved/denied，也不提前把 pending 改成 expired，
   * 该请求仍按既有 expiresAt / markExpiredPendingRequests 流程过期。
   */
  async waitForDecision(input: {
    requestId: number
    pollIntervalMs?: number
    timeoutMs?: number
    signal?: AbortSignal
  }): Promise<'approved' | 'denied' | 'expired' | 'cancelled'> {
    const pollIntervalMs = Math.max(200, input.pollIntervalMs ?? 1000)
    const timeoutMs = Math.max(1000, input.timeoutMs ?? 95_000)
    const startedAt = Date.now()
    const signal = input.signal

    if (signal?.aborted) return 'cancelled'

    while (Date.now() - startedAt <= timeoutMs) {
      const row = await (this.prisma as any).skillApprovalRequest.findUnique({
        where: { id: input.requestId },
        select: { status: true, expiresAt: true },
      })
      if (signal?.aborted) return 'cancelled'
      if (!row) return 'expired'
      if (row.status === 'approved') return 'approved'
      if (row.status === 'denied') return 'denied'
      if (row.status === 'expired') return 'expired'

      const isExpired = row.expiresAt && new Date(row.expiresAt).getTime() <= Date.now()
      if (isExpired) {
        await (this.prisma as any).skillApprovalRequest.updateMany({
          where: { id: input.requestId, status: 'pending' },
          data: {
            status: 'expired',
            decidedAt: new Date(),
          },
        })
        return 'expired'
      }

      if (await waitForPollInterval(pollIntervalMs, signal)) return 'cancelled'
    }

    if (signal?.aborted) return 'cancelled'

    await (this.prisma as any).skillApprovalRequest.updateMany({
      where: { id: input.requestId, status: 'pending' },
      data: {
        status: 'expired',
        decidedAt: new Date(),
      },
    })
    return 'expired'
  }
}

export const skillApprovalService = new SkillApprovalService()
