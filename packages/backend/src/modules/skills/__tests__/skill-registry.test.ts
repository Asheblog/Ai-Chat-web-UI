/**
 * 自定义（动态注册）Skill 工具的终态：run signal 取消后工具阶段必须是 aborted，
 * 不能落成 error；既有 skillExecutionAudit 持久化契约保持不变。
 * 审批等待也必须被 run cancel 及时唤醒，且不伪造批准/拒绝结果。
 */
jest.mock('../../../db', () => ({ prisma: {} }))

jest.mock('../runtime-adapters', () => ({
  executeSkillRuntime: jest.fn(),
}))

jest.mock('../skill-approval-service', () => ({
  skillApprovalService: {
    hasSessionApprovedSkill: jest.fn(async () => false),
    createRequest: jest.fn(),
    waitForDecision: jest.fn(),
  },
}))

import { executeSkillRuntime } from '../runtime-adapters'
import { skillApprovalService } from '../skill-approval-service'
import { WorkspaceServiceError } from '../../../services/workspace/workspace-errors'
import { createSkillRegistry } from '../skill-registry'

const runSkillRuntime = executeSkillRuntime as jest.MockedFunction<typeof executeSkillRuntime>
const approvalService = skillApprovalService as unknown as {
  hasSessionApprovedSkill: jest.Mock
  createRequest: jest.Mock
  waitForDecision: jest.Mock
}

const SKILL_ID = 1
const VERSION_ID = 11
const TOOL_NAME = 'demo_echo'
const CALL_ID = 'call-1'

const buildManifest = (riskLevel: string) => ({
  entry: 'main.py',
  risk_level: riskLevel,
  tools: [
    {
      name: TOOL_NAME,
      description: 'Echo the payload',
      input_schema: { type: 'object', properties: {} },
    },
  ],
  runtime: { type: 'python', entry: 'main.py', timeout_ms: 30000, max_output_chars: 20000 },
})

const createFakePrisma = (options: { riskLevel?: string } = {}) => {
  const riskLevel = options.riskLevel ?? 'low'
  const auditCreate = jest.fn(async () => ({}))
  const prisma: any = {
    skill: {
      findMany: jest.fn(async () => [
        { id: SKILL_ID, slug: 'demo-skill', displayName: 'Demo', defaultVersionId: VERSION_ID },
      ]),
    },
    skillBinding: { findMany: jest.fn(async () => []) },
    skillVersion: {
      findMany: jest.fn(async () => [
        {
          id: VERSION_ID,
          skillId: SKILL_ID,
          status: 'active',
          packagePath: '/tmp/demo-skill',
          manifestJson: JSON.stringify(buildManifest(riskLevel)),
          entry: 'main.py',
          riskLevel,
          activatedAt: new Date('2026-01-01T00:00:00Z'),
          createdAt: new Date('2026-01-01T00:00:00Z'),
        },
      ]),
    },
    skillExecutionAudit: { create: auditCreate },
  }
  return { prisma, auditCreate }
}

const runSkillTool = async (params: { prisma: any; signal?: AbortSignal; withStream?: boolean }) => {
  const registry = await createSkillRegistry({
    prisma: params.prisma,
    builtins: {},
    requestedSkills: {
      builtin: [],
      enabled: [{ skillId: SKILL_ID, versionId: VERSION_ID }],
    },
    sessionId: 21,
    actorUserId: 3,
  })
  const handler = registry.getHandler(TOOL_NAME)
  if (!handler) throw new Error('skill handler was not registered')

  const events: Array<Record<string, unknown>> = []
  const streamEvents: Array<Record<string, unknown>> = []
  const result = await handler.handle(
    { id: CALL_ID, type: 'function', function: { name: TOOL_NAME, arguments: '{}' } },
    { text: 'hi' },
    {
      sessionId: 21,
      actorIdentifier: 'user:3',
      actorUserId: 3,
      messageId: 210,
      requestSignal: params.signal,
      emitReasoning: () => {},
      sendToolEvent: (payload: Record<string, unknown>) => events.push(payload),
      sendStreamEvent: params.withStream
        ? (payload: Record<string, unknown>) => streamEvents.push(payload)
        : undefined,
    },
  )
  return { result, events, streamEvents }
}

describe('InstalledSkillToolHandler terminal state', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    runSkillRuntime.mockReset()
    approvalService.hasSessionApprovedSkill.mockResolvedValue(false)
  })

  it('reports aborted phase when the runtime rejects with a cancellation error', async () => {
    const { prisma, auditCreate } = createFakePrisma()
    runSkillRuntime.mockRejectedValueOnce(
      new WorkspaceServiceError('Skill 执行已取消', 499, 'WORKSPACE_EXEC_CANCELLED'),
    )

    const { result, events } = await runSkillTool({ prisma })

    const terminal = events[events.length - 1]
    expect(terminal.stage).toBe('result')
    expect(terminal.status).toBe('aborted')
    expect(terminal.phase).toBe('aborted')
    expect(JSON.parse(result.message.content)).toEqual({
      cancelled: true,
      error_code: 'WORKSPACE_EXEC_CANCELLED',
      status_code: 499,
    })

    expect(auditCreate).toHaveBeenCalledTimes(1)
    const audit = auditCreate.mock.calls[0][0].data
    expect(audit.toolName).toBe(TOOL_NAME)
    expect(audit.toolCallId).toBe(CALL_ID)
    expect(audit.error).toBeTruthy()
    expect(JSON.parse(audit.responsePayloadJson)).toMatchObject({ cancelled: true })
  })

  it('skips the sandbox when the run signal is already aborted', async () => {
    const { prisma, auditCreate } = createFakePrisma()
    const controller = new AbortController()
    controller.abort()

    const { result, events } = await runSkillTool({ prisma, signal: controller.signal })

    expect(runSkillRuntime).not.toHaveBeenCalled()
    const terminal = events[events.length - 1]
    expect(terminal.status).toBe('aborted')
    expect(terminal.phase).toBe('aborted')
    expect(JSON.parse(result.message.content)).toMatchObject({
      cancelled: true,
      error_code: 'WORKSPACE_EXEC_CANCELLED',
    })
    expect(auditCreate).toHaveBeenCalledTimes(1)
    expect(auditCreate.mock.calls[0][0].data.approvalStatus).toBe('skipped')
  })

  it('ends the approval wait on run cancel without fabricating a decision', async () => {
    const { prisma, auditCreate } = createFakePrisma({ riskLevel: 'medium' })
    const controller = new AbortController()
    approvalService.createRequest.mockResolvedValue({
      id: 77,
      expiresAt: new Date(Date.now() + 90_000),
    })
    approvalService.waitForDecision.mockResolvedValue('cancelled')

    const { result, events, streamEvents } = await runSkillTool({
      prisma,
      signal: controller.signal,
      withStream: true,
    })

    expect(approvalService.waitForDecision).toHaveBeenCalledWith(
      expect.objectContaining({ requestId: 77, signal: controller.signal }),
    )
    const terminal = events[events.length - 1]
    expect(terminal.stage).toBe('result')
    expect(terminal.status).toBe('aborted')
    expect(terminal.phase).toBe('aborted')
    expect(JSON.parse(result.message.content)).toMatchObject({ cancelled: true })
    // 只发过审批请求；不伪造审批结果
    expect(streamEvents.map((event) => event.type)).toEqual(['skill_approval_request'])

    expect(runSkillRuntime).not.toHaveBeenCalled()
    expect(auditCreate).toHaveBeenCalledTimes(1)
    const audit = auditCreate.mock.calls[0][0].data
    expect(audit.approvalRequestId).toBe(77)
    // 未消费到审批决定：审计列写 NULL，不写伪造的 approved/denied/expired
    expect(audit.approvalStatus).toBeNull()
    expect(audit.error).toBe('技能执行已取消')
  })

  it('keeps the error terminal when the approval is denied', async () => {
    const { prisma, auditCreate } = createFakePrisma({ riskLevel: 'medium' })
    approvalService.createRequest.mockResolvedValue({
      id: 78,
      expiresAt: new Date(Date.now() + 90_000),
    })
    approvalService.waitForDecision.mockResolvedValue('denied')

    const { result, events, streamEvents } = await runSkillTool({
      prisma,
      withStream: true,
    })

    const terminal = events[events.length - 1]
    expect(terminal.stage).toBe('error')
    expect(JSON.parse(result.message.content)).toEqual({ error: '技能审批未通过：denied' })
    expect(streamEvents.map((event) => event.type)).toEqual([
      'skill_approval_request',
      'skill_approval_result',
    ])
    const audit = auditCreate.mock.calls[0][0].data
    expect(audit.approvalStatus).toBe('denied')
  })

  it('keeps the error terminal for non-cancellation runtime failures', async () => {
    const { prisma, auditCreate } = createFakePrisma()
    runSkillRuntime.mockRejectedValueOnce(new Error('sandbox exploded'))

    const { result, events } = await runSkillTool({ prisma })

    const terminal = events[events.length - 1]
    expect(terminal.stage).toBe('error')
    expect(terminal.error).toBe('sandbox exploded')
    expect(JSON.parse(result.message.content)).toEqual({ error: 'sandbox exploded' })
    expect(auditCreate).toHaveBeenCalledTimes(1)
    expect(auditCreate.mock.calls[0][0].data.error).toBe('sandbox exploded')
  })

  it('keeps the error terminal for non-zero runtime exits', async () => {
    const { prisma, auditCreate } = createFakePrisma()
    runSkillRuntime.mockResolvedValueOnce({
      stdout: '',
      stderr: 'bad input',
      exitCode: 1,
      durationMs: 12,
      truncated: false,
    } as any)

    const { result, events } = await runSkillTool({ prisma })

    const terminal = events[events.length - 1]
    expect(terminal.stage).toBe('error')
    expect(JSON.parse(result.message.content)).toEqual({ error: 'bad input' })
    expect(auditCreate).toHaveBeenCalledTimes(1)
  })
})
