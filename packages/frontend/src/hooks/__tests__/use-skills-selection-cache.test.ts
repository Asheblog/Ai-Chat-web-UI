import { beforeEach, describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { resetSkillsSelectionCache, useSkillsSelection } from '@/hooks/use-skills-selection'
import { runAccountResetHandlers } from '@/store/account-reset'

const mockListSkillCatalog = vi.fn()
const mockListSessionSkillOptions = vi.fn()
const mockUpdateSessionSkillBinding = vi.fn()

vi.mock('@/features/skills/api', () => ({
  listSkillCatalog: (...args: any[]) => mockListSkillCatalog(...args),
  listSessionSkillOptions: (...args: any[]) => mockListSessionSkillOptions(...args),
  updateSessionSkillBinding: (...args: any[]) => mockUpdateSessionSkillBinding(...args),
}))

let currentUserId: number | null = 1
let currentActorState: 'authenticated' | 'anonymous' = 'authenticated'
vi.mock('@/store/auth-store', () => ({
  useAuthStore: (selector: any) =>
    selector({ actorState: currentActorState, user: currentUserId ? { id: currentUserId } : null }),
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

const draftCatalog = () => ({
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

describe('useSkillsSelection TTL cache, dedup, and account reset', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    currentUserId = 1
    currentActorState = 'authenticated'
    mockUpdateSessionSkillBinding.mockReset()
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

  it('keeps draft toggles when navigating to a session and back within the TTL window', async () => {
    mockListSkillCatalog.mockResolvedValue(draftCatalog())
    mockListSessionSkillOptions.mockResolvedValue(sessionPayload(true))

    const { result, rerender } = renderHook(
      ({ sid }: { sid: number | null }) => useSkillsSelection(sid),
      { initialProps: { sid: null as number | null } },
    )

    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(result.current.skillOptions).toHaveLength(1)
    expect(result.current.skillOptions[0].enabled).toBe(false)

    await act(async () => {
      await result.current.toggleSkillOption(22, true)
    })
    expect(result.current.enabledExtraSkills).toEqual([{ skillId: 22, versionId: 8 }])

    rerender({ sid: 101 })
    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(result.current.skillOptions[0].enabled).toBe(true)

    rerender({ sid: null })
    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(result.current.skillOptions).toHaveLength(1)
    expect(result.current.enabledExtraSkills).toEqual([{ skillId: 22, versionId: 8 }])
  })

  it('does not restore an old catalog when a toggle fails after the account reset', async () => {
    mockListSessionSkillOptions.mockResolvedValue(sessionPayload(true))
    let rejectToggle: (error: Error) => void = () => {}
    mockUpdateSessionSkillBinding.mockReturnValue(
      new Promise((_resolve, reject) => {
        rejectToggle = reject
      }),
    )

    const { result, rerender } = renderHook(() => useSkillsSelection(101))
    await act(async () => {
      await result.current.ensureLoaded()
    })
    expect(result.current.skillOptions).toHaveLength(1)

    let pending: Promise<void> | undefined
    act(() => {
      pending = result.current.toggleSkillOption(10, false)
    })

    currentActorState = 'anonymous'
    act(() => {
      runAccountResetHandlers()
    })
    rerender()

    await act(async () => {
      rejectToggle(new Error('network'))
      await pending
    })

    expect(result.current.skillOptions).toEqual([])
    expect(result.current.enabledExtraSkills).toEqual([])
  })
})
