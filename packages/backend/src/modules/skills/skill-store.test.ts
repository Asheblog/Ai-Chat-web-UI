import {
  CURATED_SKILL_SOURCES,
  clearSkillStoreCache,
  listSkillStoreCatalog,
} from './skill-store'

const samplePathForSource = (sourceKey: string, slug: string): string => {
  if (sourceKey === 'openai-skills') return `skills/.curated/${slug}/SKILL.md`
  if (sourceKey === 'expo-skills') return `plugins/expo/skills/${slug}/SKILL.md`
  return `skills/${slug}/SKILL.md`
}

const sourceKeyFromUrl = (url: string): string => {
  const match = CURATED_SKILL_SOURCES.find((s) => url.includes(`/repos/${s.owner}/${s.repo}/`))
  return match?.key ?? 'unknown'
}

describe('skill-store catalog caching and dedup', () => {
  const originalFetch = global.fetch
  const sourceCount = CURATED_SKILL_SOURCES.length

  beforeEach(() => {
    clearSkillStoreCache()
    jest.restoreAllMocks()
  })

  afterEach(() => {
    global.fetch = originalFetch
  })

  it('deduplicates concurrent requests with createInFlightDeduper', async () => {
    let resolveFirst!: (value: Response) => void
    let callIdx = 0
    global.fetch = jest.fn((url: string) => {
      callIdx += 1
      const sourceKey = sourceKeyFromUrl(String(url))
      if (callIdx === 1) {
        return new Promise<Response>((resolve) => {
          resolveFirst = resolve
        })
      }
      return Promise.resolve(
        new Response(
          JSON.stringify({
            tree: [{ type: 'blob', path: samplePathForSource(sourceKey, `skill-${callIdx}`) }],
          }),
          { status: 200 },
        ),
      )
    }) as any

    const p1 = listSkillStoreCatalog()
    const p2 = listSkillStoreCatalog()
    await new Promise((r) => setImmediate(r))
    // One catalog build fetches each curated source once across both concurrent callers
    expect((global.fetch as jest.Mock).mock.calls.length).toBe(sourceCount)

    const firstUrl = String((global.fetch as jest.Mock).mock.calls[0][0])
    resolveFirst(
      new Response(
        JSON.stringify({
          tree: [{ type: 'blob', path: samplePathForSource(sourceKeyFromUrl(firstUrl), 'skill-1') }],
        }),
        { status: 200 },
      ),
    )

    const [r1, r2] = await Promise.all([p1, p2])
    expect(r1.items.length).toBe(sourceCount)
    expect(r2.items.length).toBe(sourceCount)
    for (const src of CURATED_SKILL_SOURCES) {
      expect(r1.sourceStatuses[src.key]).toBe('live')
    }
  })

  it('uses short 30s TTL when falling back instead of 20m long cache', async () => {
    const nowSpy = jest.spyOn(Date, 'now')
    nowSpy.mockReturnValue(1_000_000)

    let phase: 'fail' | 'live' = 'fail'
    const fetchMock = jest.fn((url: string) => {
      if (phase === 'fail') {
        return Promise.resolve(new Response('rate limited', { status: 403 }))
      }
      const sourceKey = sourceKeyFromUrl(String(url))
      return Promise.resolve(
        new Response(
          JSON.stringify({
            tree: [{ type: 'blob', path: samplePathForSource(sourceKey, `live-${sourceKey}`) }],
          }),
          { status: 200 },
        ),
      )
    })
    global.fetch = fetchMock as any

    const first = await listSkillStoreCatalog()
    expect(first.sourceStatuses['openai-skills']).toBe('fallback')
    expect(fetchMock).toHaveBeenCalledTimes(sourceCount)

    // Within 30s short negative cache window (10s later): still hits cache
    nowSpy.mockReturnValue(1_010_000)
    await listSkillStoreCatalog()
    expect(fetchMock).toHaveBeenCalledTimes(sourceCount)

    // After 30s (31s later): fallback cache expired, re-fetches live catalog
    phase = 'live'
    nowSpy.mockReturnValue(1_031_000)
    const recovered = await listSkillStoreCatalog()
    expect(fetchMock).toHaveBeenCalledTimes(sourceCount * 2)
    for (const src of CURATED_SKILL_SOURCES) {
      expect(recovered.sourceStatuses[src.key]).toBe('live')
    }
  })
})
