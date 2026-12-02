import React from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { McpSection, type McpSegment } from '@/components/settings/pages/extensions/sections/mcp-section'
import { runAccountResetHandlers } from '@/store/account-reset'
import { notifyMcpCacheChanged } from '@/api/mcp-cache-invalidation'

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => {}
  Element.prototype.releasePointerCapture = () => {}
}

const mockListInstallations = vi.fn()
const mockListConnections = vi.fn()
const mockListSecrets = vi.fn()
const mockListBindings = vi.fn()
const mockUpdateBinding = vi.fn()

vi.mock('@/hooks/use-system-settings', () => ({
  useSystemSettings: () => ({
    settings: { mcpGlobalEnabled: true },
    isLoading: false,
    error: null,
    refresh: vi.fn(),
    update: vi.fn(),
    clearError: vi.fn(),
  }),
}))

vi.mock('@/features/mcp/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listInstallations: (...args: any[]) => mockListInstallations(...args),
  listConnections: (...args: any[]) => mockListConnections(...args),
  listBindings: (...args: any[]) => mockListBindings(...args),
  updateBinding: (...args: any[]) => mockUpdateBinding(...args),
}))

vi.mock('@/features/secret-vault/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listSecrets: (...args: any[]) => mockListSecrets(...args),
}))

function McpHarness({ initial = 'installations' }: { initial?: McpSegment }) {
  const [segment, setSegment] = React.useState<McpSegment>(initial)
  return <McpSection segment={segment} onSegmentChange={setSegment} />
}

describe('McpSection sub-tab TTL cache', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListInstallations.mockResolvedValue({ success: true, data: [] })
    mockListConnections.mockResolvedValue({ success: true, data: [] })
    mockListSecrets.mockResolvedValue({ success: true, data: [] })
    mockListBindings.mockResolvedValue({ success: true, data: [] })
    mockUpdateBinding.mockResolvedValue({ success: true, data: { id: 7, enabled: false } })
  })

  it('reuses cached MCP tab data across sub-tab switches and clears on account reset', async () => {
    render(<McpHarness />)
    await act(async () => {})
    expect(mockListInstallations).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('tab', { name: '连接' }))
    await act(async () => {})
    expect(mockListConnections).toHaveBeenCalledTimes(1)
    // Reuses listInstallations from the installations tab cache
    expect(mockListInstallations).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('tab', { name: '安装模板' }))
    await act(async () => {})
    expect(mockListInstallations).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('tab', { name: '绑定' }))
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(1)
    expect(mockListConnections).toHaveBeenCalledTimes(1)

    act(() => {
      runAccountResetHandlers()
    })

    fireEvent.click(screen.getByRole('tab', { name: '安装模板' }))
    await act(async () => {})
    expect(mockListInstallations).toHaveBeenCalledTimes(2)
  })

  it('drops cached bindings when the chat panel reports a binding write', async () => {
    render(<McpHarness initial="bindings" />)
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    act(() => {
      notifyMcpCacheChanged({ domains: ['bindings'], source: 'session-bindings' })
    })

    fireEvent.click(screen.getByRole('tab', { name: '安装模板' }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('tab', { name: '绑定' }))
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(2)
  })

  it('does not cache an in-flight bindings read that a chat write invalidated', async () => {
    let resolveBindings: (value: unknown) => void = () => {}
    mockListBindings.mockReturnValue(
      new Promise((resolve) => {
        resolveBindings = resolve
      }),
    )
    render(<McpHarness initial="bindings" />)
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    act(() => {
      notifyMcpCacheChanged({ domains: ['bindings'], source: 'session-bindings' })
    })
    mockListBindings.mockResolvedValue({ success: true, data: [] })
    await act(async () => {
      resolveBindings({ success: true, data: [] })
    })

    fireEvent.click(screen.getByRole('tab', { name: '安装模板' }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('tab', { name: '绑定' }))
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(2)
  })

  it('keeps plain in-flight dedupe across sub-tab switches', async () => {
    let resolveBindings: (value: unknown) => void = () => {}
    mockListBindings.mockReturnValue(
      new Promise((resolve) => {
        resolveBindings = resolve
      }),
    )
    render(<McpHarness initial="bindings" />)
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('tab', { name: '安装模板' }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('tab', { name: '绑定' }))
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    mockListBindings.mockResolvedValue({ success: true, data: [] })
    await act(async () => {
      resolveBindings({ success: true, data: [] })
    })
  })

  it('does not cache an in-flight bindings read across the account reset', async () => {
    let resolveBindings: (value: unknown) => void = () => {}
    mockListBindings.mockReturnValue(
      new Promise((resolve) => {
        resolveBindings = resolve
      }),
    )
    render(<McpHarness initial="bindings" />)
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    // 账户重置清空缓存并推进本地代际：重置前开始的读不得回填。
    act(() => {
      runAccountResetHandlers()
    })
    mockListBindings.mockResolvedValue({ success: true, data: [] })
    await act(async () => {
      resolveBindings({ success: true, data: [] })
    })

    fireEvent.click(screen.getByRole('tab', { name: '安装模板' }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('tab', { name: '绑定' }))
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(2)
  })

  it('invalidates the bindings cache as soon as a settings toggle is written', async () => {
    mockListBindings.mockResolvedValue({
      success: true,
      data: [{ id: 7, connectionId: 1, scopeType: 'session', scopeId: '42', enabled: true }],
    })
    mockListConnections.mockResolvedValue({
      success: true,
      data: [{ id: 1, name: 'MCP', installationId: 10, installation: { namespaceKey: 'ns' } }],
    })
    render(<McpHarness initial="bindings" />)
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(1)

    fireEvent.click(within(screen.getByRole('table')).getByRole('switch'))
    await waitFor(() => expect(mockUpdateBinding).toHaveBeenCalledWith(7, { enabled: false }))
    await act(async () => {})

    fireEvent.click(screen.getByRole('tab', { name: '安装模板' }))
    await act(async () => {})
    fireEvent.click(screen.getByRole('tab', { name: '绑定' }))
    await act(async () => {})
    expect(mockListBindings).toHaveBeenCalledTimes(2)
  })
})
