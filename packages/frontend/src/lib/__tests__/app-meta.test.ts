import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const ENV_KEYS = [
  'NEXT_PUBLIC_APP_VERSION',
  'NEXT_PUBLIC_APP_HEAD_COMMIT',
  'NEXT_PUBLIC_APP_HEAD_COMMIT_AT',
  'APP_VERSION',
] as const

type EnvSnapshot = Record<(typeof ENV_KEYS)[number], string | undefined>

describe('app-meta & health version resolution', () => {
  let snapshot: EnvSnapshot

  beforeEach(() => {
    snapshot = {
      NEXT_PUBLIC_APP_VERSION: process.env.NEXT_PUBLIC_APP_VERSION,
      NEXT_PUBLIC_APP_HEAD_COMMIT: process.env.NEXT_PUBLIC_APP_HEAD_COMMIT,
      NEXT_PUBLIC_APP_HEAD_COMMIT_AT: process.env.NEXT_PUBLIC_APP_HEAD_COMMIT_AT,
      APP_VERSION: process.env.APP_VERSION,
    }
    for (const key of ENV_KEYS) {
      delete process.env[key]
    }
    vi.resetModules()
  })

  afterEach(() => {
    for (const key of ENV_KEYS) {
      const value = snapshot[key]
      if (value === undefined) {
        delete process.env[key]
      } else {
        process.env[key] = value
      }
    }
    vi.resetModules()
  })

  it('uses v2.6.1 default release metadata when NEXT_PUBLIC_APP_* env vars are unset', async () => {
    const meta = await import('@/lib/app-meta')

    expect(meta.APP_RELEASE_VERSION).toBe('2.6.1')
    expect(meta.APP_HEAD_COMMIT).toBe('1a7d806')
    expect(meta.APP_HEAD_COMMIT_AT).toBe('2026-12-26 11:19')
    expect(meta.APP_VERSION).toBe('v2.6.1 · 2026-12-26 11:19 · 1a7d806')
    expect(meta.APP_UPDATE_DATE).toBe('2026-12-26')
    expect(meta.APP_UPDATE_NOTES).toContainEqual(expect.objectContaining({ commit: '5681e0f' }))
    for (const item of meta.APP_UPDATE_NOTES) {
      expect(item.commit).toMatch(/^[0-9a-f]{7}$/)
      expect(item.summary.trim().length).toBeGreaterThan(0)
    }
  })

  it('composes APP_VERSION from injected commit and timestamp when NEXT_PUBLIC_APP_VERSION is omitted', async () => {
    process.env.NEXT_PUBLIC_APP_HEAD_COMMIT = '  123abcd  '
    process.env.NEXT_PUBLIC_APP_HEAD_COMMIT_AT = ' 2026-12-03 09:30 '

    const meta = await import('@/lib/app-meta')

    expect(meta.APP_HEAD_COMMIT).toBe('123abcd')
    expect(meta.APP_HEAD_COMMIT_AT).toBe('2026-12-03 09:30')
    expect(meta.APP_VERSION).toBe('v2.6.1 · 2026-12-03 09:30 · 123abcd')
  })

  it('prefers trimmed NEXT_PUBLIC_APP_VERSION over derived fallback', async () => {
    process.env.NEXT_PUBLIC_APP_VERSION = '  v2.3.0 · 2026-12-03 10:00 · cafe999  '

    const meta = await import('@/lib/app-meta')

    expect(meta.APP_VERSION).toBe('v2.3.0 · 2026-12-03 10:00 · cafe999')
  })

  it('falls back to defaults when NEXT_PUBLIC_APP_* values are whitespace', async () => {
    process.env.NEXT_PUBLIC_APP_VERSION = '   '
    process.env.NEXT_PUBLIC_APP_HEAD_COMMIT = ''
    process.env.NEXT_PUBLIC_APP_HEAD_COMMIT_AT = '\t '

    const meta = await import('@/lib/app-meta')

    expect(meta.APP_HEAD_COMMIT).toBe('1a7d806')
    expect(meta.APP_HEAD_COMMIT_AT).toBe('2026-12-26 11:19')
    expect(meta.APP_VERSION).toBe('v2.6.1 · 2026-12-26 11:19 · 1a7d806')
  })

  it('prefers runtime process.env.APP_VERSION in /api/health and falls back to APP_VERSION', async () => {
    const { GET } = await import('@/app/api/health/route')
    const defaultBody = await (await GET()).json()
    expect(defaultBody.version).toBe('v2.6.1 · 2026-12-26 11:19 · 1a7d806')

    process.env.APP_VERSION = '  v2.3.0 · 2026-12-03 11:11 · feed123  '
    const envBody = await (await GET()).json()
    expect(envBody.version).toBe('v2.3.0 · 2026-12-03 11:11 · feed123')

    process.env.APP_VERSION = '   '
    const fallbackBody = await (await GET()).json()
    expect(fallbackBody.version).toBe('v2.6.1 · 2026-12-26 11:19 · 1a7d806')
  })
})
