import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import {
  resetMcpSessionBindingsCache,
  useMcpSessionBindings,
} from '@/hooks/use-mcp-session-bindings'
import { runAccountResetHandlers } from '@/store/account-reset'

const mockListConnections = vi.fn()
const mockListBindings = vi.fn()
const mockListSessionTools = vi.fn()

vi.mock('@/features/mcp/api', () => ({
  listConnections: (...args: any[]) => mockListConnections(...args),
  listBindings: (...args: any[]) => mockListBindings(...args),
  listSessionTools: (...args: any[]) => mockListSessionTools(...args),
  createBinding: vi.fn(),
  updateBinding: vi.fn(),
}))

vi.mock('@/store/auth-store', () => ({
  useAuthStore: (selector: any) =>
    selector({ actorState: 'authenticated', user: { id: 1 } }),
}))

describe('useMcpSessionBindings user-level cache and account reset', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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

    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(mockListConnections).toHaveBeenCalledTimes(1)
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    // Switch to session 2: user-level listConnections is cached, only session 2 bindings/tools fetched
    rerender({ sid: 2 })
    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(mockListConnections).toHaveBeenCalledTimes(1)
    expect(mockListBindings).toHaveBeenCalledTimes(2)

    // Switch back to session 1 within 30s: zero network requests
    rerender({ sid: 1 })
    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(mockListConnections).toHaveBeenCalledTimes(1)
    expect(mockListBindings).toHaveBeenCalledTimes(2)
  })

  it('clears cached MCP data when runAccountResetHandlers runs', async () => {
    const { result } = renderHook(() => useMcpSessionBindings(1, { mcpGlobalEnabled: true }))
    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(mockListConnections).toHaveBeenCalledTimes(1)

    act(() => {
      runAccountResetHandlers()
    })

    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(mockListConnections).toHaveBeenCalledTimes(2)
    expect(mockListBindings).toHaveBeenCalledTimes(2)
  })
})
