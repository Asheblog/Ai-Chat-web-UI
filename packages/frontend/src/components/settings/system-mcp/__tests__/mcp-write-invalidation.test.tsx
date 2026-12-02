import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { BindingsTab } from '../bindings-tab'
import { ConnectionsTab } from '../connections-tab'

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false
  Element.prototype.setPointerCapture = () => {}
  Element.prototype.releasePointerCapture = () => {}
}

const notifySpy = vi.hoisted(() => vi.fn())
vi.mock('@/api/mcp-cache-invalidation', () => ({
  notifyMcpCacheChanged: (...args: any[]) => notifySpy(...args),
  readMcpCacheRevision: () => 0,
  subscribeMcpCacheChanges: () => () => {},
}))

const toastSpy = vi.hoisted(() => vi.fn())
vi.mock('@/components/ui/use-toast', () => ({
  useToast: () => ({ toast: toastSpy }),
  toast: toastSpy,
}))

const mcpApiMocks = vi.hoisted(() => ({
  listConnections: vi.fn(),
  listInstallations: vi.fn(),
  listBindings: vi.fn(),
  updateBinding: vi.fn(),
  updateConnection: vi.fn(),
}))
vi.mock('@/features/mcp/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  ...mcpApiMocks,
}))

const secretVaultMocks = vi.hoisted(() => ({ listSecrets: vi.fn() }))
vi.mock('@/features/secret-vault/api', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listSecrets: secretVaultMocks.listSecrets,
}))

const connection = { id: 1, name: 'MCP', installationId: 10, enabled: true, installation: { namespaceKey: 'ns' } }
const binding = { id: 7, connectionId: 1, scopeType: 'session' as const, scopeId: '42', enabled: true }

describe('MCP settings writes broadcast invalidations for the chat panel', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mcpApiMocks.listConnections.mockResolvedValue({ success: true, data: [connection] })
    mcpApiMocks.listInstallations.mockResolvedValue({ success: true, data: [] })
    mcpApiMocks.listBindings.mockResolvedValue({ success: true, data: [binding] })
    mcpApiMocks.updateBinding.mockResolvedValue({ success: true, data: { id: 7, enabled: false } })
    mcpApiMocks.updateConnection.mockResolvedValue({ success: true, data: { id: 1, enabled: false } })
    secretVaultMocks.listSecrets.mockResolvedValue({ success: true, data: [] })
  })

  afterEach(() => {
    cleanup()
  })

  test('binding toggle broadcasts a bindings change', async () => {
    render(<BindingsTab />)
    await act(async () => {})

    fireEvent.click(screen.getByRole('switch'))

    await waitFor(() => expect(mcpApiMocks.updateBinding).toHaveBeenCalledWith(7, { enabled: false }))
    expect(notifySpy).toHaveBeenCalledWith({ domains: ['bindings'], source: 'settings-tabs' })
  })

  test('connection toggle broadcasts a connections change', async () => {
    render(<ConnectionsTab />)
    await act(async () => {})

    fireEvent.click(screen.getByRole('switch'))

    await waitFor(() => expect(mcpApiMocks.updateConnection).toHaveBeenCalledWith(1, { enabled: false }))
    expect(notifySpy).toHaveBeenCalledWith({ domains: ['connections'], source: 'settings-tabs' })
  })
})
