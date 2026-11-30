import { randomUUID } from 'node:crypto'
import { spawn } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { workspaceService } from '../../../services/workspace/workspace-service'
import {
  ensureHttpsGitUrl,
  resolveWorkspacePath,
} from '../../../services/workspace/workspace-path'
import { WorkspaceServiceError } from '../../../services/workspace/workspace-errors'
import type {
  IToolHandler,
  ToolCall,
  ToolCallContext,
  ToolDefinition,
  ToolHandlerResult,
  WorkspaceHandlerConfig,
} from '../../../agent-runtime/tool-handler-types'

const sanitizeRepoFolderName = (value: string) => {
  const trimmed = (value || '').trim()
  if (!trimmed) return null
  if (trimmed.includes('..') || trimmed.includes('/') || trimmed.includes('\\')) {
    return null
  }
  if (!/^[A-Za-z0-9._-]+$/.test(trimmed)) {
    return null
  }
  return trimmed
}

const deriveRepoNameFromUrl = (rawUrl: string) => {
  try {
    const parsed = new URL(rawUrl)
    const parts = parsed.pathname.split('/').filter(Boolean)
    const last = parts[parts.length - 1] || 'repo'
    const withoutGit = last.replace(/\.git$/i, '')
    return sanitizeRepoFolderName(withoutGit) || 'repo'
  } catch {
    return 'repo'
  }
}

const runGitClone = async (params: {
  cwd: string
  url: string
  branch?: string
  targetPath: string
  timeoutMs: number
  signal?: AbortSignal
}) => {
  if (params.signal?.aborted) {
    throw new WorkspaceServiceError('workspace git clone 已取消', 499, 'WORKSPACE_EXEC_CANCELLED')
  }

  const args = ['clone', '--depth=1']
  if (params.branch) {
    args.push('--branch', params.branch, '--single-branch')
  }
  args.push(params.url, params.targetPath)

  return new Promise<{ stdout: string; stderr: string; exitCode: number | null; durationMs: number }>((resolve, reject) => {
    const startedAt = Date.now()
    let settled = false
    let cancelled = false
    const child = spawn('git', args, {
      cwd: params.cwd,
      stdio: 'pipe',
      windowsHide: true,
    })

    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let timer: NodeJS.Timeout | null = null

    const cleanup = () => {
      if (timer) {
        clearTimeout(timer)
        timer = null
      }
      params.signal?.removeEventListener('abort', onAbort)
    }

    const settleReject = (error: Error) => {
      if (settled) return
      settled = true
      cleanup()
      reject(error)
    }

    const settleResolve = (result: { stdout: string; stderr: string; exitCode: number | null; durationMs: number }) => {
      if (settled) return
      settled = true
      cleanup()
      resolve(result)
    }

    const onAbort = () => {
      cancelled = true
      try {
        child.kill('SIGKILL')
      } catch {
        // ignore
      }
      settleReject(
        new WorkspaceServiceError('workspace git clone 已取消', 499, 'WORKSPACE_EXEC_CANCELLED'),
      )
    }

    if (params.timeoutMs > 0) {
      timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        settleReject(
          new WorkspaceServiceError(
            `git clone 超时（${params.timeoutMs}ms）`,
            408,
            'WORKSPACE_GIT_CLONE_TIMEOUT',
          ),
        )
      }, params.timeoutMs)
    }

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort()
        return
      }
      params.signal.addEventListener('abort', onAbort, { once: true })
    }

    child.on('error', (error: any) => {
      if (cancelled) {
        settleReject(
          new WorkspaceServiceError('workspace git clone 已取消', 499, 'WORKSPACE_EXEC_CANCELLED'),
        )
        return
      }
      if (error?.code === 'ENOENT') {
        settleReject(new WorkspaceServiceError('系统未安装 git', 503, 'WORKSPACE_GIT_NOT_AVAILABLE'))
        return
      }
      settleReject(error)
    })

    child.stdout.on('data', (chunk: Buffer) => stdoutChunks.push(chunk))
    child.stderr.on('data', (chunk: Buffer) => stderrChunks.push(chunk))

    child.on('close', (code) => {
      if (cancelled) {
        settleReject(
          new WorkspaceServiceError('workspace git clone 已取消', 499, 'WORKSPACE_EXEC_CANCELLED'),
        )
        return
      }
      settleResolve({
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
        exitCode: typeof code === 'number' ? code : null,
        durationMs: Math.max(0, Date.now() - startedAt),
      })
    })
  })
}

export class WorkspaceGitCloneToolHandler implements IToolHandler {
  readonly toolName = 'workspace_git_clone'
  private readonly config: WorkspaceHandlerConfig

  constructor(config: WorkspaceHandlerConfig) {
    this.config = config
  }

  get toolDefinition(): ToolDefinition {
    return {
      type: 'function',
      function: {
        name: 'workspace_git_clone',
        description:
          'Clone a public Git repository into /workspace/repos for code analysis. Only https URLs are allowed.',
        parameters: {
          type: 'object',
          properties: {
            url: {
              type: 'string',
              description: 'Git repository URL (https only).',
            },
            branch: {
              type: 'string',
              description: 'Optional branch name. Defaults to repository default branch.',
            },
            target: {
              type: 'string',
              description: 'Optional destination folder name under /workspace/repos.',
            },
          },
          required: ['url'],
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
    const callId = toolCall.id || randomUUID()
    const urlRaw = typeof args.url === 'string' ? args.url : ''
    const branchRaw = typeof args.branch === 'string' ? args.branch.trim() : ''
    const targetRaw = typeof args.target === 'string' ? args.target : ''

    let url = ''
    try {
      url = ensureHttpsGitUrl(urlRaw)
    } catch (error) {
      const message = error instanceof Error ? error.message : 'git 地址无效'
      context.sendToolEvent({
        id: callId,
        tool: this.toolName,
        stage: 'error',
        error: message,
      })
      return {
        toolCallId: callId,
        toolName: this.toolName,
        message: {
          role: 'tool',
          tool_call_id: toolCall.id,
          name: this.toolName,
          content: JSON.stringify({ error: message }),
        },
      }
    }

    const targetFolder =
      sanitizeRepoFolderName(targetRaw) ||
      deriveRepoNameFromUrl(url)

    if (!targetFolder) {
      const message = 'target 目录名无效'
      context.sendToolEvent({ id: callId, tool: this.toolName, stage: 'error', error: message })
      return {
        toolCallId: callId,
        toolName: this.toolName,
        message: {
          role: 'tool',
          tool_call_id: toolCall.id,
          name: this.toolName,
          content: JSON.stringify({ error: message }),
        },
      }
    }

    const branch = branchRaw || undefined

    context.sendToolEvent({
      id: callId,
      tool: this.toolName,
      stage: 'start',
      summary: `开始克隆仓库到 repos/${targetFolder}`,
      details: {
        url,
        branch,
        target: `repos/${targetFolder}`,
      },
    })

    try {
      if (context.requestSignal?.aborted) {
        throw new WorkspaceServiceError('workspace git clone 已取消', 499, 'WORKSPACE_EXEC_CANCELLED')
      }
      const workspace = await workspaceService.ensureWorkspace(context.sessionId)
      const targetRelativePath = path.join('repos', targetFolder)
      const targetResolved = await resolveWorkspacePath(workspace.rootPath, targetRelativePath, {
        allowRoot: false,
        requireExists: false,
      })

      const alreadyExists = await fs
        .access(targetResolved.absolutePath)
        .then(() => true)
        .catch(() => false)
      if (alreadyExists) {
        throw new WorkspaceServiceError(
          `目标目录已存在：${targetResolved.relativePath}`,
          409,
          'WORKSPACE_GIT_TARGET_EXISTS',
        )
      }

      const cloneResult = await runGitClone({
        cwd: workspace.rootPath,
        url,
        branch,
        targetPath: targetResolved.absolutePath,
        timeoutMs: this.config.gitCloneTimeoutMs,
        signal: context.requestSignal,
      })

      if ((cloneResult.exitCode ?? 1) !== 0) {
        throw new WorkspaceServiceError(
          cloneResult.stderr.trim() || cloneResult.stdout.trim() || 'git clone 失败',
          500,
          'WORKSPACE_GIT_CLONE_FAILED',
          {
            exitCode: cloneResult.exitCode,
          },
        )
      }

      context.sendToolEvent({
        id: callId,
        tool: this.toolName,
        stage: 'result',
        summary: `仓库已克隆到 ${targetResolved.relativePath}`,
        details: {
          path: targetResolved.relativePath,
          durationMs: cloneResult.durationMs,
          stdout: cloneResult.stdout.trim() || undefined,
        },
      })

      return {
        toolCallId: callId,
        toolName: this.toolName,
        message: {
          role: 'tool',
          tool_call_id: toolCall.id,
          name: this.toolName,
          content: JSON.stringify({
            ok: true,
            path: targetResolved.relativePath,
            branch: branch || 'default',
            duration_ms: cloneResult.durationMs,
          }),
        },
      }
    } catch (error) {
      if (error instanceof WorkspaceServiceError && error.code === 'WORKSPACE_EXEC_CANCELLED') {
        context.sendToolEvent({
          id: callId,
          tool: this.toolName,
          stage: 'result',
          status: 'aborted',
          phase: 'aborted',
          summary: '仓库克隆已取消',
        })
        return {
          toolCallId: callId,
          toolName: this.toolName,
          message: {
            role: 'tool',
            tool_call_id: toolCall.id,
            name: this.toolName,
            content: JSON.stringify({
              cancelled: true,
              error_code: 'WORKSPACE_EXEC_CANCELLED',
            }),
          },
        }
      }
      const message = error instanceof Error ? error.message : 'workspace git clone 失败'
      context.sendToolEvent({
        id: callId,
        tool: this.toolName,
        stage: 'error',
        error: message,
      })
      return {
        toolCallId: callId,
        toolName: this.toolName,
        message: {
          role: 'tool',
          tool_call_id: toolCall.id,
          name: this.toolName,
          content: JSON.stringify({ error: message }),
        },
      }
    }
  }
}
