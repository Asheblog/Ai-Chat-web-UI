/**
 * Python 代码执行工具处理器（workspace 沙箱版）
 */

import { randomUUID } from 'node:crypto'
import { truncateText } from '../../../utils/parsers'
import { workspacePythonRuntime } from '../../../services/workspace/workspace-python-runtime'
import { WorkspaceServiceError } from '../../../services/workspace/workspace-errors'
import type {
  IToolHandler,
  ToolCall,
  ToolCallContext,
  ToolDefinition,
  ToolHandlerResult,
  PythonHandlerConfig,
} from '../../../agent-runtime/tool-handler-types'

export class PythonToolHandler implements IToolHandler {
  readonly toolName = 'python_runner'
  private config: PythonHandlerConfig

  constructor(config: PythonHandlerConfig) {
    this.config = config
  }

  get toolDefinition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: 'python_runner',
        description:
          'Execute Python code inside the isolated workspace sandbox. Do NOT run pip install in user code. Import modules directly (do not swallow ModuleNotFoundError/ImportError with try/except) and let the runtime auto-install missing packages. Save downloadable files to /workspace/artifacts and explicitly declare publishable files in downloadable_files.',
        parameters: {
          type: 'object',
          properties: {
            code: {
              type: 'string',
              description:
                'Python code to execute in sandbox. Do not call pip install manually, and do not swallow ModuleNotFoundError/ImportError with try/except. Use /workspace/artifacts for downloadable outputs.',
            },
            input: {
              type: 'string',
              description: 'Optional standard input passed to the Python process.',
            },
            downloadable_files: {
              type: 'array',
              description:
                'Explicit list of files that can be downloaded by users. Only declared files will be published. Use relative paths like artifacts/report.xlsx (or /workspace/artifacts/report.xlsx).',
              items: {
                type: 'string',
              },
            },
          },
          required: ['code'],
        },
      },
    }
  }

  canHandle(toolName: string): boolean {
    return toolName === this.toolName
  }

  async handle(
    toolCall: ToolCall,
    args: Record<string, unknown>,
    context: ToolCallContext,
  ): Promise<ToolHandlerResult> {
    const source = typeof args.code === 'string' ? args.code : ''
    const stdin = typeof args.input === 'string' ? args.input : undefined
    const downloadableFiles = Array.isArray(args.downloadable_files)
      ? args.downloadable_files.filter((item): item is string => typeof item === 'string')
      : undefined
    const callId = toolCall.id || randomUUID()

    if (!source.trim()) {
      const error = '模型未提供 Python code'
      context.sendToolEvent({
        id: callId,
        tool: 'python_runner',
        stage: 'error',
        error,
      })
      return {
        toolCallId: callId,
        toolName: this.toolName,
        message: {
          role: 'tool',
          tool_call_id: toolCall.id,
          name: 'python_runner',
          content: JSON.stringify({ error }),
        },
      }
    }

    const preview = truncateText(source.replace(/\s+/g, ' '), 180)
    const baseDetails: Record<string, unknown> = { code: source }
    if (stdin !== undefined) {
      baseDetails.input = stdin
    }
    if (Array.isArray(downloadableFiles) && downloadableFiles.length > 0) {
      baseDetails.downloadableFiles = downloadableFiles
    }

    context.sendToolEvent({
      id: callId,
      tool: 'python_runner',
      stage: 'start',
      summary: preview,
      details: baseDetails,
    })

    try {
      const result = await workspacePythonRuntime.runPythonSnippet({
        sessionId: context.sessionId,
        messageId: context.messageId ?? null,
        toolCallId: callId,
        code: source,
        input: stdin,
        downloadableFiles,
        timeoutMs: this.config.timeoutMs,
        maxOutputChars: this.config.maxOutputChars,
        maxSourceChars: this.config.maxSourceChars,
        signal: context.requestSignal,
      })

      const resultPreview = truncateText(
        result.stdout.trim() ||
          (result.stderr ? `stderr: ${result.stderr.trim()}` : 'Python 运行完成'),
        220,
      )

      const resultDetails: Record<string, unknown> = {
        ...baseDetails,
        stdout: result.stdout,
        stderr: result.stderr,
        exitCode: result.exitCode,
        durationMs: result.durationMs,
      }
      if (result.truncated) {
        resultDetails.truncated = true
      }
      if (Array.isArray(result.autoInstalledRequirements) && result.autoInstalledRequirements.length > 0) {
        resultDetails.autoInstalledRequirements = result.autoInstalledRequirements
      }
      if (Array.isArray(result.artifacts) && result.artifacts.length > 0) {
        resultDetails.artifacts = result.artifacts
      }

      context.sendToolEvent({
        id: callId,
        tool: 'python_runner',
        stage: 'result',
        summary: resultPreview,
        details: resultDetails,
      })

      if (context.sendStreamEvent && Array.isArray(result.artifacts) && result.artifacts.length > 0) {
        context.sendStreamEvent({
          type: 'artifact',
          artifacts: result.artifacts,
        })
      }

      return {
        toolCallId: callId,
        toolName: this.toolName,
        message: {
          role: 'tool',
          tool_call_id: toolCall.id,
          name: 'python_runner',
          content: JSON.stringify({
            stdout: result.stdout,
            stderr: result.stderr,
            exit_code: result.exitCode,
            duration_ms: result.durationMs,
            truncated: result.truncated || undefined,
            auto_installed_requirements:
              Array.isArray(result.autoInstalledRequirements) && result.autoInstalledRequirements.length > 0
                ? result.autoInstalledRequirements
                : undefined,
            artifacts:
              Array.isArray(result.artifacts) && result.artifacts.length > 0
                ? result.artifacts
                : undefined,
          }),
        },
      }
    } catch (pythonError: unknown) {
      const isCancelled =
        pythonError instanceof WorkspaceServiceError &&
        pythonError.code === 'WORKSPACE_EXEC_CANCELLED'
      if (isCancelled) {
        context.sendToolEvent({
          id: callId,
          tool: 'python_runner',
          stage: 'result',
          status: 'aborted',
          phase: 'aborted',
          summary: 'Python 执行已取消',
          details: {
            ...baseDetails,
            cancelled: true,
            code: pythonError.code,
            statusCode: pythonError.statusCode,
          },
        })
        return {
          toolCallId: callId,
          toolName: this.toolName,
          message: {
            role: 'tool',
            tool_call_id: toolCall.id,
            name: 'python_runner',
            content: JSON.stringify({
              cancelled: true,
              error_code: pythonError.code,
              status_code: pythonError.statusCode,
            }),
          },
        }
      }
      const message = pythonError instanceof Error ? pythonError.message : 'Python 执行失败'
      const isRuntimeUnavailable =
        pythonError instanceof WorkspaceServiceError &&
        pythonError.code === 'WORKSPACE_DOCKER_UNAVAILABLE'
      const workspaceErrorDetails =
        pythonError instanceof WorkspaceServiceError && pythonError.details
          ? pythonError.details
          : undefined
      context.sendToolEvent({
        id: callId,
        tool: 'python_runner',
        stage: 'error',
        error: message,
        details: {
          ...baseDetails,
          code: pythonError instanceof WorkspaceServiceError ? pythonError.code : undefined,
          statusCode: pythonError instanceof WorkspaceServiceError ? pythonError.statusCode : undefined,
          errorDetails: workspaceErrorDetails,
        },
      })
      return {
        toolCallId: callId,
        toolName: this.toolName,
        message: {
          role: 'tool',
          tool_call_id: toolCall.id,
          name: 'python_runner',
          content: JSON.stringify({
            error: message,
            unavailable: isRuntimeUnavailable || undefined,
            error_code: pythonError instanceof WorkspaceServiceError ? pythonError.code : undefined,
            status_code: pythonError instanceof WorkspaceServiceError ? pythonError.statusCode : undefined,
            error_details: workspaceErrorDetails,
          }),
        },
      }
    }
  }
}
