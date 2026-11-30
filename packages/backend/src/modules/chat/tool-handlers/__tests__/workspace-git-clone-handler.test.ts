import { EventEmitter } from 'node:events'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { WorkspaceGitCloneToolHandler } from '../workspace-git-clone-handler'
import { workspaceService } from '../../../../services/workspace/workspace-service'
import type { ToolCallContext } from '../../../../agent-runtime/tool-handler-types'

jest.mock('node:child_process', () => ({ spawn: jest.fn() }))

jest.mock('../../../../services/workspace/workspace-service', () => ({
  workspaceService: { ensureWorkspace: jest.fn() },
}))

const mockSpawn = spawn as unknown as jest.Mock
const mockEnsureWorkspace = workspaceService.ensureWorkspace as unknown as jest.Mock

type FakeChild = EventEmitter & {
  stdout: EventEmitter
  stderr: EventEmitter
  kill: jest.Mock
}

const createFakeChild = (): FakeChild => {
  const child = new EventEmitter() as FakeChild
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.kill = jest.fn()
  return child
}

const buildContext = (overrides: Partial<ToolCallContext> = {}): ToolCallContext => ({
  sessionId: 41,
  messageId: 42,
  emitReasoning: jest.fn(),
  sendToolEvent: jest.fn(),
  ...overrides,
})

const toolCall = { id: 'call-git-clone' } as any
const cloneArgs = { url: 'https://github.com/example/demo.git' }

const waitFor = async (predicate: () => boolean, description: string) => {
  const deadline = Date.now() + 3_000
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`timed out waiting for ${description}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
}

const pathExists = (target: string) =>
  fs
    .access(target)
    .then(() => true)
    .catch(() => false)

const eventsOf = (context: ToolCallContext) =>
  (context.sendToolEvent as jest.Mock).mock.calls.map(
    (call: unknown[]) => call[0] as Record<string, any>,
  )

const abortedContent = { cancelled: true, error_code: 'WORKSPACE_EXEC_CANCELLED' }

let workspaceRoot = ''

const buildHandler = (gitCloneTimeoutMs = 60_000) =>
  new WorkspaceGitCloneToolHandler({
    enabled: true,
    listMaxEntries: 200,
    readMaxChars: 20_000,
    gitCloneTimeoutMs,
  })

const reposPath = () => path.join(workspaceRoot, 'repos')
const finalRepoPath = () => path.join(reposPath(), 'demo')

const stagingEntries = async () => {
  try {
    const entries = await fs.readdir(reposPath())
    return entries.filter((name) => name.startsWith('.clone-'))
  } catch {
    return []
  }
}

const simulateClonedRepo = async (
  stagedRepoPath: string,
  files: Record<string, string>,
) => {
  await fs.mkdir(stagedRepoPath, { recursive: true })
  for (const [name, content] of Object.entries(files)) {
    const target = path.join(stagedRepoPath, name)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, content)
  }
}

const startClone = (signal: AbortSignal) =>
  buildHandler().handle(toolCall, cloneArgs, buildContext({ requestSignal: signal }))

describe('WorkspaceGitCloneToolHandler staging and cancellation', () => {
  beforeEach(async () => {
    jest.clearAllMocks()
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'aichat-git-clone-test-'))
    mockEnsureWorkspace.mockResolvedValue({ rootPath: workspaceRoot })
  })

  afterEach(async () => {
    if (workspaceRoot) {
      await fs.rm(workspaceRoot, { recursive: true, force: true })
    }
    workspaceRoot = ''
  })

  it('does not spawn git, create repos or touch the workspace when the run signal is already aborted', async () => {
    const controller = new AbortController()
    controller.abort()
    const context = buildContext({ requestSignal: controller.signal })

    const result = await buildHandler().handle(toolCall, cloneArgs, context)

    expect(mockSpawn).not.toHaveBeenCalled()
    expect(mockEnsureWorkspace).not.toHaveBeenCalled()
    expect(await pathExists(reposPath())).toBe(false)

    const events = eventsOf(context)
    expect(events.map((event) => event.stage)).toEqual(['start', 'result'])
    expect(events[1]).toMatchObject({
      id: 'call-git-clone',
      tool: 'workspace_git_clone',
      stage: 'result',
      status: 'aborted',
      phase: 'aborted',
      summary: '仓库克隆已取消',
    })
    expect(JSON.parse(result.message.content)).toEqual(abortedContent)
  })

  it('clones into a staging directory and publishes only on success', async () => {
    const child = createFakeChild()
    mockSpawn.mockReturnValue(child)
    const controller = new AbortController()

    const pending = startClone(controller.signal)
    await waitFor(() => mockSpawn.mock.calls.length === 1, 'git spawn')

    const [command, spawnArgs] = mockSpawn.mock.calls[0]
    expect(command).toBe('git')
    const stagedRepoPath = spawnArgs[3]
    expect(spawnArgs.slice(0, 3)).toEqual([
      'clone',
      '--depth=1',
      'https://github.com/example/demo.git',
    ])
    expect(path.basename(stagedRepoPath)).toBe('repo')
    expect(path.dirname(path.dirname(stagedRepoPath))).toBe(reposPath())
    expect(path.basename(path.dirname(stagedRepoPath)).startsWith('.clone-')).toBe(true)
    expect(await pathExists(finalRepoPath())).toBe(false)

    await simulateClonedRepo(stagedRepoPath, { 'README.md': 'cloned content' })
    child.emit('close', 0)

    const result = await pending
    expect(JSON.parse(result.message.content)).toMatchObject({ ok: true, path: 'repos/demo' })
    expect(await fs.readFile(path.join(finalRepoPath(), 'README.md'), 'utf8')).toBe('cloned content')
    expect(await stagingEntries()).toEqual([])

    // cleanup() 同时清掉 deadline 与 abort 监听器：成功后 abort 不应再杀进程。
    controller.abort()
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('kills the in-flight clone, returns an aborted result and only removes this run staging directory', async () => {
    const child = createFakeChild()
    mockSpawn.mockReturnValue(child)
    const controller = new AbortController()
    const context = buildContext({ requestSignal: controller.signal })

    const pending = buildHandler().handle(toolCall, cloneArgs, context)
    await waitFor(() => mockSpawn.mock.calls.length === 1, 'git spawn')
    const stagedRepoPath = mockSpawn.mock.calls[0][1][3]
    await simulateClonedRepo(stagedRepoPath, { 'partial.txt': 'half' })

    controller.abort()

    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledWith('SIGKILL')

    const result = await pending
    const events = eventsOf(context)
    expect(events.filter((event) => event.stage === 'error')).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({
      stage: 'result',
      status: 'aborted',
      phase: 'aborted',
      summary: '仓库克隆已取消',
    })
    expect(JSON.parse(result.message.content)).toEqual(abortedContent)
    expect(await pathExists(finalRepoPath())).toBe(false)
    expect(await stagingEntries()).toEqual([])

    // 子进程被 SIGKILL 后仍会异步发 error/close；已取消的结果不得被改写。
    child.emit('error', Object.assign(new Error('killed'), { code: 'ESRCH' }))
    child.emit('close', 0)
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(JSON.parse(result.message.content)).toEqual(abortedContent)
    controller.abort()
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('leaves a pre-existing final target untouched when a clone is cancelled mid-flight', async () => {
    const child = createFakeChild()
    mockSpawn.mockReturnValue(child)
    const controller = new AbortController()

    const pending = startClone(controller.signal)
    await waitFor(() => mockSpawn.mock.calls.length === 1, 'git spawn')
    await fs.mkdir(finalRepoPath(), { recursive: true })
    await fs.writeFile(path.join(finalRepoPath(), 'sentinel.txt'), 'keep me')

    controller.abort()
    await pending

    expect(await fs.readFile(path.join(finalRepoPath(), 'sentinel.txt'), 'utf8')).toBe('keep me')
    expect(await stagingEntries()).toEqual([])
  })

  it('does not spawn when the signal aborts while the workspace is being prepared', async () => {
    let releaseEnsureWorkspace!: (value: { rootPath: string }) => void
    mockEnsureWorkspace.mockReturnValueOnce(
      new Promise((resolve) => {
        releaseEnsureWorkspace = resolve
      }),
    )
    const controller = new AbortController()
    const context = buildContext({ requestSignal: controller.signal })

    const pending = buildHandler().handle(toolCall, cloneArgs, context)
    await waitFor(() => mockEnsureWorkspace.mock.calls.length === 1, 'workspace preparation')

    controller.abort()
    releaseEnsureWorkspace({ rootPath: workspaceRoot })

    const result = await pending
    expect(mockSpawn).not.toHaveBeenCalled()
    expect(await pathExists(finalRepoPath())).toBe(false)
    expect(await stagingEntries()).toEqual([])

    const events = eventsOf(context)
    expect(events.filter((event) => event.stage === 'error')).toHaveLength(0)
    expect(events.at(-1)).toMatchObject({ stage: 'result', status: 'aborted' })
    expect(JSON.parse(result.message.content)).toEqual(abortedContent)
  })

  it('cleans the staging directory when git clone fails, leaving no final target', async () => {
    const child = createFakeChild()
    mockSpawn.mockReturnValue(child)
    const context = buildContext({ requestSignal: new AbortController().signal })

    const pending = buildHandler().handle(toolCall, cloneArgs, context)
    await waitFor(() => mockSpawn.mock.calls.length === 1, 'git spawn')
    const stagedRepoPath = mockSpawn.mock.calls[0][1][3]
    await simulateClonedRepo(stagedRepoPath, { 'partial.txt': 'half' })

    child.stderr.emit('data', Buffer.from('fatal: repository not found'))
    child.emit('close', 128)

    const result = await pending
    expect(JSON.parse(result.message.content)).toEqual({ error: 'fatal: repository not found' })
    expect(eventsOf(context).at(-1)).toMatchObject({
      stage: 'error',
      error: 'fatal: repository not found',
    })
    expect(await pathExists(finalRepoPath())).toBe(false)
    expect(await stagingEntries()).toEqual([])
  })

  it('cleans the staging directory when the clone deadline expires', async () => {
    const child = createFakeChild()
    mockSpawn.mockReturnValue(child)
    const context = buildContext({ requestSignal: new AbortController().signal })

    const pending = buildHandler(300).handle(toolCall, cloneArgs, context)
    await waitFor(() => mockSpawn.mock.calls.length === 1, 'git spawn')
    const stagedRepoPath = mockSpawn.mock.calls[0][1][3]
    await simulateClonedRepo(stagedRepoPath, { 'partial.txt': 'half' })

    const result = await pending
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(JSON.parse(result.message.content).error).toMatch(/超时/)
    expect(await pathExists(finalRepoPath())).toBe(false)
    expect(await stagingEntries()).toEqual([])
  })

  it('rejects an existing target directory before spawning and never deletes it', async () => {
    await fs.mkdir(finalRepoPath(), { recursive: true })
    await fs.writeFile(path.join(finalRepoPath(), 'sentinel.txt'), 'keep me')
    const context = buildContext({ requestSignal: new AbortController().signal })

    const result = await buildHandler().handle(toolCall, cloneArgs, context)

    expect(mockSpawn).not.toHaveBeenCalled()
    expect(JSON.parse(result.message.content)).toEqual({ error: '目标目录已存在：repos/demo' })
    expect(await fs.readFile(path.join(finalRepoPath(), 'sentinel.txt'), 'utf8')).toBe('keep me')
    expect(await stagingEntries()).toEqual([])
  })

  it('rejects an existing file at the target path without overwriting it', async () => {
    await fs.mkdir(reposPath(), { recursive: true })
    await fs.writeFile(finalRepoPath(), 'plain file')
    const context = buildContext({ requestSignal: new AbortController().signal })

    const result = await buildHandler().handle(toolCall, cloneArgs, context)

    expect(mockSpawn).not.toHaveBeenCalled()
    expect(JSON.parse(result.message.content)).toEqual({ error: '目标目录已存在：repos/demo' })
    expect(await fs.readFile(finalRepoPath(), 'utf8')).toBe('plain file')
    expect(await stagingEntries()).toEqual([])
  })

  it('never overwrites a target created while the clone is running', async () => {
    const child = createFakeChild()
    mockSpawn.mockReturnValue(child)
    const context = buildContext({ requestSignal: new AbortController().signal })

    const pending = buildHandler().handle(toolCall, cloneArgs, context)
    await waitFor(() => mockSpawn.mock.calls.length === 1, 'git spawn')
    const stagedRepoPath = mockSpawn.mock.calls[0][1][3]
    await simulateClonedRepo(stagedRepoPath, { 'README.md': 'cloned content' })

    // 克隆期间另一个运行创建了最终目标：发布必须失败且不得覆盖。
    await fs.mkdir(finalRepoPath(), { recursive: true })
    await fs.writeFile(path.join(finalRepoPath(), 'sentinel.txt'), 'keep me')
    child.emit('close', 0)

    const result = await pending
    expect(JSON.parse(result.message.content)).toEqual({ error: '目标目录已存在：repos/demo' })
    expect(eventsOf(context).at(-1)).toMatchObject({
      stage: 'error',
      error: '目标目录已存在：repos/demo',
    })
    expect(await fs.readFile(path.join(finalRepoPath(), 'sentinel.txt'), 'utf8')).toBe('keep me')
    expect(await pathExists(path.join(finalRepoPath(), 'README.md'))).toBe(false)
    expect(await stagingEntries()).toEqual([])
  })
})
