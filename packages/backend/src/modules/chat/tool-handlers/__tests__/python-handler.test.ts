import { PythonToolHandler } from '../python-handler'
import { workspacePythonRuntime } from '../../../../services/workspace/workspace-python-runtime'
import { WorkspaceServiceError } from '../../../../services/workspace/workspace-errors'
import type { ToolCallContext } from '../../../../agent-runtime/tool-handler-types'

jest.mock('../../../../services/workspace/workspace-python-runtime', () => ({
  workspacePythonRuntime: {
    runPythonSnippet: jest.fn(),
  },
}))

const buildContext = (overrides: Partial<ToolCallContext> = {}): ToolCallContext => ({
  sessionId: 11,
  messageId: 22,
  emitReasoning: jest.fn(),
  sendToolEvent: jest.fn(),
  ...overrides,
})

const buildHandler = () =>
  new PythonToolHandler({
    timeoutMs: 30_000,
    maxOutputChars: 20_000,
    maxSourceChars: 50_000,
  })

describe('PythonToolHandler', () => {
  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('emits aborted result event without error when cancelled', async () => {
    const controller = new AbortController()
    controller.abort()
    ;(workspacePythonRuntime.runPythonSnippet as jest.Mock).mockRejectedValueOnce(
      new WorkspaceServiceError('workspace 执行已取消', 499, 'WORKSPACE_EXEC_CANCELLED'),
    )

    const context = buildContext({ requestSignal: controller.signal })
    const result = await buildHandler().handle(
      { id: 'call-cancel' } as any,
      { code: 'print(1)' },
      context,
    )

    expect(workspacePythonRuntime.runPythonSnippet).toHaveBeenCalledWith(
      expect.objectContaining({
        signal: controller.signal,
      }),
    )

    const events = (context.sendToolEvent as jest.Mock).mock.calls.map((c) => c[0])
    expect(events).toHaveLength(2)
    expect(events[0]).toMatchObject({ id: 'call-cancel', tool: 'python_runner', stage: 'start' })
    expect(events[1]).toMatchObject({
      id: 'call-cancel',
      tool: 'python_runner',
      stage: 'result',
      status: 'aborted',
      phase: 'aborted',
      summary: 'Python 执行已取消',
      details: expect.objectContaining({
        cancelled: true,
        code: 'WORKSPACE_EXEC_CANCELLED',
        statusCode: 499,
      }),
    })
    expect(events[1]).not.toHaveProperty('error')

    expect(JSON.parse(result.message.content)).toEqual({
      cancelled: true,
      error_code: 'WORKSPACE_EXEC_CANCELLED',
      status_code: 499,
    })
  })

  it('emits error stage for non-cancel errors', async () => {
    ;(workspacePythonRuntime.runPythonSnippet as jest.Mock).mockRejectedValueOnce(
      new WorkspaceServiceError('Docker 不可用，workspace 执行已禁用', 503, 'WORKSPACE_DOCKER_UNAVAILABLE'),
    )

    const context = buildContext()
    const result = await buildHandler().handle(
      { id: 'call-err' } as any,
      { code: 'print(1)' },
      context,
    )

    const lastEvent = (context.sendToolEvent as jest.Mock).mock.calls.at(-1)?.[0]
    expect(lastEvent).toMatchObject({
      id: 'call-err',
      tool: 'python_runner',
      stage: 'error',
      error: 'Docker 不可用，workspace 执行已禁用',
      details: expect.objectContaining({
        code: 'WORKSPACE_DOCKER_UNAVAILABLE',
        statusCode: 503,
      }),
    })

    expect(JSON.parse(result.message.content)).toMatchObject({
      error: 'Docker 不可用，workspace 执行已禁用',
      unavailable: true,
      error_code: 'WORKSPACE_DOCKER_UNAVAILABLE',
      status_code: 503,
    })
  })
})
