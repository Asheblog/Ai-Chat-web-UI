import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { resetMcpSessionBindingsCache, useMcpSessionBindings } from '@/hooks/use-mcp-session-bindings'
import { runAccountResetHandlers } from '@/store/account-reset'
import { notifyMcpCacheChanged, subscribeMcpCacheChanges } from '@/api/mcp-cache-invalidation'

const mockListConnections = vi.fn()
const mockListBindings = vi.fn()
const mockListSessionTools = vi.fn()
const mockCreateBinding = vi.fn()
const mockUpdateBinding = vi.fn()

vi.mock('@/features/mcp/api', () => ({
  listConnections: (...args: any[]) => mockListConnections(...args),
  listBindings: (...args: any[]) => mockListBindings(...args),
  listSessionTools: (...args: any[]) => mockListSessionTools(...args),
  createBinding: (...args: any[]) => mockCreateBinding(...args),
  updateBinding: (...args: any[]) => mockUpdateBinding(...args),
}))

let currentActorState: 'authenticated' | 'anonymous' = 'authenticated'
vi.mock('@/store/auth-store', () => ({
  useAuthStore: (selector: any) => selector({ actorState: currentActorState, user: { id: 1 } }),
}))

const sessionBinding = (enabled = true, scopeId = '42') => ({
  id: 100,
  connectionId: 1,
  scopeType: 'session',
  scopeId,
  enabled,
})

const deferred = <T,>() => {
  let resolve: (value: T) => void = () => {}
  let reject: (reason?: unknown) => void = () => {}
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const load = (result: any) => act(async () => { await result.current.ensureLoaded() })

const collectChanges = () => {
  const changes: Array<{ domains: readonly string[]; source: string }> = []
  const unsubscribe = subscribeMcpCacheChanges((change) => {
    changes.push({ domains: [...change.domains], source: change.source })
  })
  return { changes, unsubscribe }
}

describe('useMcpSessionBindings user-level cache and account reset', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentActorState = 'authenticated'
    mockCreateBinding.mockReset()
    mockUpdateBinding.mockReset()
    resetMcpSessionBindingsCache()
    mockListConnections.mockResolvedValue({
      data: [{ id: 1, name: 'MCP', installationId: 10, installation: { namespaceKey: 'ns' } }],
    })
    mockListBindings.mockResolvedValue({ data: [] })
    mockListSessionTools.mockResolvedValue({ data: [] })
  })

  it('reuses user-level listConnections across different sessions and caches visited session data', async () => {
    const settings = { mcpGlobalEnabled: true }
    const { result, rerender } = renderHook(
      ({ sid }: { sid: number }) => useMcpSessionBindings(sid, settings),
      { initialProps: { sid: 1 } },
    )
    await load(result)
    expect(mockListConnections).toHaveBeenCalledTimes(1)
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    // 会话 2 只拉会话数据；切回会话 1 在 TTL 内零请求。
    rerender({ sid: 2 })
    await load(result)
    expect(mockListConnections).toHaveBeenCalledTimes(1)
    expect(mockListBindings).toHaveBeenCalledTimes(2)

    rerender({ sid: 1 })
    await load(result)
    expect(mockListConnections).toHaveBeenCalledTimes(1)
    expect(mockListBindings).toHaveBeenCalledTimes(2)
  })

  it('clears cached MCP data when runAccountResetHandlers runs', async () => {
    const { result } = renderHook(() => useMcpSessionBindings(1, { mcpGlobalEnabled: true }))
    await load(result)
    expect(mockListConnections).toHaveBeenCalledTimes(1)

    act(() => runAccountResetHandlers())
    await load(result)
    expect(mockListConnections).toHaveBeenCalledTimes(2)
    expect(mockListBindings).toHaveBeenCalledTimes(2)
  })

  it('ignores a late toggle result after switching sessions', async () => {
    mockListBindings.mockImplementation(async ({ scopeId }: any) => ({
      data: [sessionBinding(true, scopeId)],
    }))
    mockListSessionTools.mockImplementation(async (sid: number) => ({
      data: [{ id: sid === 42 ? 1 : 2, connectionId: 1, originalName: `tool-${sid}`, pinned: true }],
    }))
    const toggle = deferred<unknown>()
    mockUpdateBinding.mockReturnValue(toggle.promise)

    const settings = { mcpGlobalEnabled: true }
    const { result, rerender } = renderHook(
      ({ sid }: { sid: number }) => useMcpSessionBindings(sid, settings),
      { initialProps: { sid: 42 } },
    )
    await load(result)
    expect(result.current.sessionTools[0]?.originalName).toBe('tool-42')

    let pending: Promise<void> | undefined
    act(() => { pending = result.current.toggleBinding(1, false) })

    rerender({ sid: 99 })
    await load(result)
    expect(result.current.sessionTools[0]?.originalName).toBe('tool-99')
    expect(result.current.connectionOptions[0]?.enabled).toBe(true)

    await act(async () => {
      toggle.resolve({ data: { id: 100, enabled: false } })
      await pending
    })
    expect(result.current.sessionTools[0]?.originalName).toBe('tool-99')
    expect(result.current.connectionOptions[0]?.enabled).toBe(true)
  })

  it('does not restore old MCP data when a toggle fails after the account reset', async () => {
    mockListBindings.mockResolvedValue({ data: [sessionBinding(false)] })
    const toggle = deferred<never>()
    mockUpdateBinding.mockReturnValue(toggle.promise)

    const { result, rerender } = renderHook(() => useMcpSessionBindings(42, { mcpGlobalEnabled: true }))
    await load(result)
    expect(result.current.connectionOptions).toHaveLength(1)

    let pending: Promise<void> | undefined
    act(() => { pending = result.current.toggleBinding(1, true) })

    currentActorState = 'anonymous'
    act(() => runAccountResetHandlers())
    rerender()

    await act(async () => {
      toggle.reject(new Error('network'))
      await pending
    })
    expect(result.current.connectionOptions).toEqual([])
    expect(result.current.sessionTools).toEqual([])
  })

  it('refetches both caches after the settings panel reports an MCP write', async () => {
    const { result } = renderHook(() => useMcpSessionBindings(1, { mcpGlobalEnabled: true }))
    await load(result)
    expect(mockListConnections).toHaveBeenCalledTimes(1)
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    act(() => notifyMcpCacheChanged({ domains: ['bindings'], source: 'settings-tabs' }))
    await load(result)
    expect(mockListConnections).toHaveBeenCalledTimes(1)
    expect(mockListBindings).toHaveBeenCalledTimes(2)

    act(() => notifyMcpCacheChanged({ domains: ['connections'], source: 'settings-tabs' }))
    await load(result)
    expect(mockListConnections).toHaveBeenCalledTimes(2)
    expect(mockListBindings).toHaveBeenCalledTimes(3)
  })

  it('broadcasts the binding write so the settings panel drops its cache', async () => {
    mockListBindings.mockResolvedValue({ data: [sessionBinding()] })
    const { changes, unsubscribe } = collectChanges()
    try {
      const { result } = renderHook(() => useMcpSessionBindings(42, { mcpGlobalEnabled: true }))
      await load(result)
      mockUpdateBinding.mockResolvedValue({ data: { id: 100, enabled: false } })
      await act(async () => { await result.current.toggleBinding(1, false) })
      expect(changes).toContainEqual({ domains: ['bindings'], source: 'session-bindings' })
    } finally {
      unsubscribe()
    }
  })

  it('keeps read dedupe but drops an in-flight read invalidated by another panel', async () => {
    const stale = deferred<unknown>()
    mockListBindings.mockReturnValue(stale.promise)
    const { result } = renderHook(() => useMcpSessionBindings(42, { mcpGlobalEnabled: true }))
    let first: Promise<void> | undefined
    let second: Promise<void> | undefined
    act(() => {
      first = result.current.ensureLoaded()
      second = result.current.ensureLoaded()
    })
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    act(() => notifyMcpCacheChanged({ domains: ['bindings'], source: 'settings-tabs' }))
    mockListBindings.mockResolvedValue({ data: [] })
    await act(async () => {
      stale.resolve({ data: [] })
      await Promise.all([first, second])
    })
    await load(result)
    expect(mockListBindings).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['own write', () => notifyMcpCacheChanged({ domains: ['bindings'], source: 'session-bindings' })],
    ['account reset', () => runAccountResetHandlers()],
  ])('does not land the pre-write in-flight read after %s', async (_label, invalidate) => {
    const { result } = renderHook(() => useMcpSessionBindings(42, { mcpGlobalEnabled: true }))
    await load(result)
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    act(() => notifyMcpCacheChanged({ domains: ['bindings'], source: 'settings-tabs' }))
    const stale = deferred<unknown>()
    mockListBindings.mockReturnValueOnce(stale.promise)
    let staleRead: Promise<void> | undefined
    act(() => { staleRead = result.current.ensureLoaded() })
    expect(mockListBindings).toHaveBeenCalledTimes(2)

    act(invalidate)
    mockListBindings.mockResolvedValueOnce({ data: [sessionBinding(false)] })
    await load(result)
    expect(mockListBindings).toHaveBeenCalledTimes(3)

    await act(async () => {
      stale.resolve({ data: [sessionBinding(true)] })
      await staleRead
    })
    await load(result)
    expect(mockListBindings).toHaveBeenCalledTimes(3)
    expect(result.current.connectionOptions[0]?.enabled).toBe(false)
  })

  it('keeps the persisted binding when the derived tools refresh fails', async () => {
    mockListBindings.mockResolvedValue({ data: [sessionBinding()] })
    const { changes, unsubscribe } = collectChanges()
    try {
      const { result } = renderHook(() => useMcpSessionBindings(42, { mcpGlobalEnabled: true }))
      await load(result)
      expect(result.current.connectionOptions[0]?.enabled).toBe(true)

      mockUpdateBinding.mockResolvedValue({ data: { id: 100, enabled: false } })
      mockListSessionTools.mockRejectedValueOnce(new Error('tools down'))
      await act(async () => { await result.current.toggleBinding(1, false) })

      expect(mockUpdateBinding).toHaveBeenCalledWith(100, { enabled: false })
      expect(result.current.connectionOptions[0]?.enabled).toBe(false)
      expect(result.current.connectionOptions[0]?.updating).toBe(false)
      expect(changes).toContainEqual({ domains: ['bindings'], source: 'session-bindings' })

      mockListBindings.mockResolvedValue({ data: [sessionBinding(false)] })
      await load(result)
      expect(mockListBindings).toHaveBeenCalledTimes(2)
    } finally {
      unsubscribe()
    }
  })
})
