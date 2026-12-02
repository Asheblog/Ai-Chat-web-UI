import {
  createEmbeddingProvider,
  EmbeddingService,
  OpenAIEmbeddingProvider,
  type EmbeddingConfig,
} from './embedding-service'

describe('embedding provider selection', () => {
  test('rejects a retired engine from persisted or untyped configuration', () => {
    expect(() => createEmbeddingProvider({ engine: 'ollama', model: 'model' } as unknown as EmbeddingConfig)).toThrow('Unknown embedding engine')
  })

  test('keeps OpenAI-compatible embeddings', () => {
    expect(createEmbeddingProvider({ engine: 'openai', model: 'text-embedding-3-small', apiKey: 'test' })).toBeInstanceOf(OpenAIEmbeddingProvider)
  })
})

describe('EmbeddingService query cache & in-flight deduplication', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    jest.restoreAllMocks()
  })

  test('caches query embeddings with TTL, deduplicates concurrent calls, and clears on updateConfig', async () => {
    let now = 10_000
    let fetchCount = 0
    global.fetch = jest.fn(async () => {
      fetchCount += 1
      await new Promise((resolve) => setTimeout(resolve, 10))
      return new Response(
        JSON.stringify({
          data: [{ index: 0, embedding: [fetchCount, 0.5, 0.25] }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const service = new EmbeddingService(
      {
        engine: 'openai',
        model: 'text-embedding-3-small',
        apiKey: 'key-1',
        apiUrl: 'https://api.example.com/v1',
      },
      { ttlMs: 15 * 60 * 1000, maxEntries: 512, now: () => now },
    )

    // Concurrent calls for same query share one in-flight provider request
    const [a, b] = await Promise.all([service.embed('hello world'), service.embed('hello world')])
    expect(fetchCount).toBe(1)
    expect(a).toEqual([1, 0.5, 0.25])
    expect(b).toEqual([1, 0.5, 0.25])

    // Returned vectors are cloned so caller mutations cannot corrupt cache
    a[0] = 999
    const c = await service.embed('hello world')
    expect(fetchCount).toBe(1)
    expect(c).toEqual([1, 0.5, 0.25])

    // updateConfig clears cached query embeddings
    service.updateConfig({
      engine: 'openai',
      model: 'text-embedding-3-large',
      apiKey: 'key-1',
      apiUrl: 'https://api.example.com/v1',
    })
    const d = await service.embed('hello world')
    expect(fetchCount).toBe(2)
    expect(d).toEqual([2, 0.5, 0.25])

    // Expiration after 15m triggers re-fetch
    now += 15 * 60 * 1000 + 1
    const e = await service.embed('hello world')
    expect(fetchCount).toBe(3)
    expect(e).toEqual([3, 0.5, 0.25])
  })
})
