import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { resetSkillsSelectionCache, useSkillsSelection } from '@/hooks/use-skills-selection'
import { runAccountResetHandlers } from '@/store/account-reset'

const mockListSkillCatalog = vi.fn()
const mockListSessionSkillOptions = vi.fn()

vi.mock('@/features/skills/api', () => ({
  listSkillCatalog: (...args: any[]) => mockListSkillCatalog(...args),
  listSessionSkillOptions: (...args: any[]) => mockListSessionSkillOptions(...args),
  updateSessionSkillBinding: vi.fn(),
}))

let currentUserId: number | null = 1
vi.mock('@/store/auth-store', () => ({
  useAuthStore: (selector: any) =>
    selector({ actorState: 'authenticated', user: currentUserId ? { id: currentUserId } : null }),
}))

const sessionPayload = (enabled = true) => ({
  success: true,
  data: {
    items: [
      {
        id: 10,
        slug: 'skill-a',
        displayName: 'Skill A',
        defaultVersion: { id: 5, version: '1.0.0', status: 'active' },
        sessionBinding: { id: 1, enabled, versionId: 5 },
      },
    ],
  },
})

describe('useSkillsSelection TTL cache, dedup, and account reset', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentUserId = 1
    resetSkillsSelectionCache()
  })

  it('caches session options across session switches and deduplicates concurrent draft loads', async () => {
    mockListSessionSkillOptions.mockResolvedValue(sessionPayload(true))

    const { result, rerender } = renderHook(({ sid }: { sid: number | null }) => useSkillsSelection(sid), {
      initialProps: { sid: 101 as number | null },
    })

    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(mockListSessionSkillOptions).toHaveBeenCalledTimes(1)

    // Switch to draft and back to 101 -> hits 30s TTL cache
    mockListSkillCatalog.mockResolvedValue({ success: true, data: [] })
    rerender({ sid: null })
    await act(async () => {
      await Promise.all([result.current.ensureLoaded(), result.current.ensureExtraSkills()])
    })
    expect(mockListSkillCatalog).toHaveBeenCalledTimes(1)

    rerender({ sid: 101 })
    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(mockListSessionSkillOptions).toHaveBeenCalledTimes(1)
    expect(result.current.skillOptions).toHaveLength(1)
  })

  it('clears cached skill entries on runAccountResetHandlers()', async () => {
    mockListSessionSkillOptions.mockResolvedValue(sessionPayload(true))
    const { result } = renderHook(() => useSkillsSelection(101))

    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(mockListSessionSkillOptions).toHaveBeenCalledTimes(1)

    act(() => {
      runAccountResetHandlers()
    })

    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(mockListSessionSkillOptions).toHaveBeenCalledTimes(2)
  })

  it('preserves draft skill toggles across ensureExtraSkills when baseline catalog is cached', async () => {
    mockListSkillCatalog.mockResolvedValue({
      success: true,
      data: [
        {
          id: 22,
          slug: 'draft-skill',
          displayName: 'Draft Skill',
          visibility: 'user_private',
          status: 'active',
          defaultVersion: { id: 8, version: '1.0.0', status: 'active' },
        },
      ],
    })
    const { result } = renderHook(() => useSkillsSelection(null))

    await act(async () => {
      await result.current.ensureLoaded()
    })
    act(() => {
      result.current.toggleSkillOption(22, true)
    })

    let refs: Array<{ skillId: number; versionId: number }> = []
    await act(async () => {
      refs = await result.current.ensureExtraSkills()
    })
    expect(refs).toEqual([{ skillId: 22, versionId: 8 }])
    expect(result.current.enabledExtraSkills).toEqual([{ skillId: 22, versionId: 8 }])
  })
})
