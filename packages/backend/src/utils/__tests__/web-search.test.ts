import { runWebSearch, runWebSearchParallel } from '../web-search'
import { DEEPSEEK_SEARCH_ENDPOINT } from '../deepseek-tools'

describe('runWebSearch image mapping', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    jest.restoreAllMocks()
  })

  test('keeps different images from one source page without claiming provider date filtering', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify({
      results: ['a', 'b'].map((id) => ({
        title: id,
        url: 'https://example.com/gallery',
        date: '2026-01-10',
        image: { originurl: 'https://example.com/' + id + '.png' },
      })),
    }))) as typeof fetch

    const result = await runWebSearchParallel({
      engines: ['deepseek'],
      apiKeys: { deepseek: 'test-key' },
      queries: [{ query: '配图', queryLanguage: 'zh' }],
      scope: 'image',
      timeRange: { start: '2026-01-01' },
      limit: 5,
    })

    expect(result.hits.map((hit) => hit.imageUrl)).toEqual([
      'https://example.com/a.png',
      'https://example.com/b.png',
    ])
    expect(result.tasks[0].timeRangeApplied).toBe(false)
  })

  test('does not claim provider date filtering when the query fills the DeepSeek limit', async () => {
    global.fetch = jest.fn(async () => new Response(JSON.stringify({ results: [] }))) as typeof fetch

    const result = await runWebSearchParallel({
      engines: ['deepseek'],
      apiKeys: { deepseek: 'test-key' },
      queries: [{ query: '中'.repeat(10000), queryLanguage: 'zh' }],
      timeRange: { start: '2026-01-01' },
      limit: 5,
    })

    expect(result.tasks[0]).toMatchObject({ status: 'success', timeRangeApplied: false })
  })

  test('maps metaso image metadata fields', async () => {
    global.fetch = jest.fn(async () =>
      new Response(
        JSON.stringify({
          images: [
            {
              title: 'Image A',
              url: 'https://example.com/page-a',
              imageUrl: 'https://cdn.example.com/a.jpg',
              thumbnail: 'https://cdn.example.com/a-thumb.jpg',
              description: 'desc-a',
            },
          ],
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      ),
    ) as typeof fetch

    const hits = await runWebSearch('image query', {
      engine: 'metaso',
      apiKey: 'test-key',
      scope: 'image',
      limit: 3,
    })

    expect(hits).toHaveLength(1)
    expect(hits[0].title).toBe('Image A')
    expect(hits[0].url).toBe('https://example.com/page-a')
    expect(hits[0].imageUrl).toBe('https://cdn.example.com/a.jpg')
    expect(hits[0].thumbnailUrl).toBe('https://cdn.example.com/a-thumb.jpg')
  })

  test('tavily requests include_images and maps per-result images', async () => {
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'))
      expect(body.include_images).toBe(true)
      return new Response(
        JSON.stringify({
          results: [
            {
              title: 'News A',
              url: 'https://example.com/a',
              content: 'snippet-a',
              images: ['https://cdn.example.com/a.jpg'],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as jest.MockedFunction<typeof fetch>
    global.fetch = fetchMock

    const hits = await runWebSearch('news', {
      engine: 'tavily',
      apiKey: 'test-key',
      limit: 3,
    })

    expect(hits[0].imageUrl).toBe('https://cdn.example.com/a.jpg')
    expect(hits[0].thumbnailUrl).toBe('https://cdn.example.com/a.jpg')
  })

  test('tavily image scope maps top-level images with descriptions', async () => {
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'))
      expect(body.include_images).toBe(true)
      expect(body.include_image_descriptions).toBe(true)
      return new Response(
        JSON.stringify({
          images: [
            {
              url: 'https://cdn.example.com/top-a.jpg',
              description: '新闻配图 A',
            },
            'https://cdn.example.com/top-b.jpg',
          ],
          results: [
            {
              title: 'News A',
              url: 'https://example.com/a',
              content: 'snippet-a',
              images: ['https://cdn.example.com/page-a.jpg'],
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as jest.MockedFunction<typeof fetch>
    global.fetch = fetchMock

    const hits = await runWebSearch('news images', {
      engine: 'tavily',
      apiKey: 'test-key',
      scope: 'image',
      limit: 5,
    })

    expect(hits).toHaveLength(2)
    expect(hits[0].imageUrl).toBe('https://cdn.example.com/top-a.jpg')
    expect(hits[0].snippet).toBe('新闻配图 A')
    expect(hits[0].url).toBe('https://cdn.example.com/top-a.jpg')
    expect(hits[1].imageUrl).toBe('https://cdn.example.com/top-b.jpg')
  })

  test('brave maps nested thumbnail original/src', async () => {
    global.fetch = jest.fn(async () =>
      new Response(
        JSON.stringify({
          web: {
            results: [
              {
                title: 'Brave News',
                url: 'https://example.com/brave',
                description: 'desc',
                thumbnail: {
                  src: 'https://imgs.search.brave.com/thumb.jpg',
                  original: 'https://cdn.example.com/original.jpg',
                },
              },
            ],
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    ) as typeof fetch

    const hits = await runWebSearch('brave news', {
      engine: 'brave',
      apiKey: 'test-key',
      limit: 3,
    })

    expect(hits[0].imageUrl).toBe('https://cdn.example.com/original.jpg')
    expect(hits[0].thumbnailUrl).toBe('https://imgs.search.brave.com/thumb.jpg')
  })

  test('brave image scope calls image search endpoint and maps images', async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toContain('/res/v1/images/search')
      return new Response(
        JSON.stringify({
          results: [
            {
              title: 'Brave Image',
              url: 'https://example.com/brave-image-page',
              description: 'image desc',
              thumbnail: { src: 'https://imgs.search.brave.com/thumb.jpg' },
              imageUrl: 'https://cdn.example.com/full.jpg',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as jest.MockedFunction<typeof fetch>
    global.fetch = fetchMock

    const hits = await runWebSearch('brave image', {
      engine: 'brave',
      apiKey: 'test-key',
      scope: 'image',
      limit: 3,
    })

    expect(hits[0].url).toBe('https://example.com/brave-image-page')
    expect(hits[0].imageUrl).toBe('https://cdn.example.com/full.jpg')
    expect(hits[0].thumbnailUrl).toBe('https://imgs.search.brave.com/thumb.jpg')
  })

  test('exa requests imageLinks and maps image + extras', async () => {
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'))
      expect(body.contents?.extras?.imageLinks).toBe(5)
      return new Response(
        JSON.stringify({
          results: [
            {
              title: 'Exa Doc',
              url: 'https://example.com/exa',
              highlights: ['highlight'],
              image: 'https://cdn.example.com/cover.png',
              favicon: 'https://example.com/favicon.ico',
              extras: { imageLinks: ['https://cdn.example.com/extra.jpg'] },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as jest.MockedFunction<typeof fetch>
    global.fetch = fetchMock

    const hits = await runWebSearch('exa query', {
      engine: 'exa',
      apiKey: 'test-key',
      limit: 3,
    })

    expect(hits[0].imageUrl).toBe('https://cdn.example.com/cover.png')
    expect(hits[0].thumbnailUrl).toBe('https://example.com/favicon.ico')
  })

  test('exa image scope flattens page images into image hits', async () => {
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body || '{}'))
      expect(body.contents?.extras?.imageLinks).toBe(10)
      return new Response(
        JSON.stringify({
          results: [
            {
              title: 'Exa News',
              url: 'https://example.com/exa-news',
              highlights: ['highlight'],
              image: 'https://cdn.example.com/cover.png',
              extras: {
                imageLinks: [
                  'https://cdn.example.com/extra1.jpg',
                  'https://cdn.example.com/extra2.jpg',
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as jest.MockedFunction<typeof fetch>
    global.fetch = fetchMock

    const hits = await runWebSearch('exa images', {
      engine: 'exa',
      apiKey: 'test-key',
      scope: 'image',
      limit: 5,
    })

    expect(hits.map((hit) => hit.imageUrl)).toEqual([
      'https://cdn.example.com/cover.png',
      'https://cdn.example.com/extra1.jpg',
      'https://cdn.example.com/extra2.jpg',
    ])
    expect(hits[0].url).toBe('https://example.com/exa-news')
    expect(hits[1].url).toBe('https://example.com/exa-news')
    expect(hits[1].title).toContain('Exa News')
  })
})

describe('runWebSearch deepseek adapter', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    jest.restoreAllMocks()
  })

  test('uses the fixed DeepSeek endpoint even when a global endpoint is configured', async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      expect(String(input)).toBe(DEEPSEEK_SEARCH_ENDPOINT)
      return new Response(
        JSON.stringify({
          results: [{ title: 'DS', url: 'https://example.com/ds', snippet: 's', summary: 'summary' }],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as jest.MockedFunction<typeof fetch>
    global.fetch = fetchMock

    const hits = await runWebSearch('deepseek query', {
      engine: 'deepseek',
      apiKey: 'k',
      limit: 3,
      endpoint: 'https://attacker.example/search',
      scope: 'webpage',
    })

    expect(hits).toHaveLength(1)
    expect(hits[0].snippet).toBe('summary')
  })

  test('supports text_to_image via image scope and maps image hits', async () => {
    const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body.type).toBe('text_to_image')
      return new Response(
        JSON.stringify({
          type: 'text_to_image',
          results: [
            {
              title: 'DS Image',
              url: 'https://example.com/ds-img',
              snippet: 'short',
              summary: 'long summary',
              content: [],
              image: {
                image_alt: '海报图',
                url: 'https://ds-temp.example.com/img/1',
                thumbnail_url: 'https://ds-temp.example.com/img/1-thumb',
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as jest.MockedFunction<typeof fetch>
    global.fetch = fetchMock

    const hits = await runWebSearch('image query', {
      engine: 'deepseek',
      apiKey: 'k',
      limit: 3,
      scope: 'image',
    })

    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({
      url: 'https://example.com/ds-img',
      imageUrl: 'https://ds-temp.example.com/img/1',
      thumbnailUrl: 'https://ds-temp.example.com/img/1-thumb',
      imageAlt: '海报图',
      contentKind: 'snippet',
      contentSource: 'deepseek',
    })
  })

  test('rejects non-web/non-image scopes instead of returning generic web results', async () => {
    const fetchMock = jest.fn() as jest.MockedFunction<typeof fetch>
    global.fetch = fetchMock

    await expect(
      runWebSearch('video query', {
        engine: 'deepseek',
        apiKey: 'k',
        limit: 3,
        scope: 'video',
      }),
    ).rejects.toThrow(/scope/i)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
