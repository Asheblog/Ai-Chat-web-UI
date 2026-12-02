import React from 'react'
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { McpSection, type McpSegment } from '@/components/settings/pages/extensions/sections/mcp-section'
import { runAccountResetHandlers } from '@/store/account-reset'

const mockListInstallations = vi.fn()
const mockListConnections = vi.fn()
const mockListSecrets = vi.fn()
const mockListBindings = vi.fn()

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
}))

vi.mock('@/features/secret-vault/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listSecrets: (...args: any[]) => mockListSecrets(...args),
}))

function McpHarness() {
  const [segment, setSegment] = React.useState<McpSegment>('installations')
  return <McpSection segment={segment} onSegmentChange={setSegment} />
}

describe('McpSection sub-tab TTL cache', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mockListInstallations.mockResolvedValue({ success: true, data: [] })
    mockListConnections.mockResolvedValue({ success: true, data: [] })
    mockListSecrets.mockResolvedValue({ success: true, data: [] })
    mockListBindings.mockResolvedValue({ success: true, data: [] })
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
})
