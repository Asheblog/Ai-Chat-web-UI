import { createToolHandlerRegistry } from '../registry'
import { ReverseImageSearchToolHandler } from '../reverse-image-search-handler'
import { DEEPSEEK_SEARCH_ENDPOINT } from '../../../../utils/deepseek-tools'
import type { ToolCallContext, WebSearchHandlerConfig } from '../../../../agent-runtime/tool-handler-types'

const jsonResponse = (payload: unknown, status = 200) =>
  new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  })

const createConfig = (overrides: Partial<WebSearchHandlerConfig> = {}): WebSearchHandlerConfig => ({
  enabled: true,
  engines: ['deepseek'],
  apiKeys: { deepseek: 'ds-key' },
  resultLimit: 4,
  domains: [],
  ...overrides,
})

const createContext = (overrides: Partial<ToolCallContext> = {}): ToolCallContext => ({
  sessionId: 1,
  emitReasoning: jest.fn(),
  sendToolEvent: jest.fn(),
  ...overrides,
})

describe('reverse_image_search registration and execution', () => {
  const originalFetch = global.fetch

  afterEach(() => {
    global.fetch = originalFetch
    jest.restoreAllMocks()
  })

  it('registers reverse_image_search only when DeepSeek search is enabled with a key', () => {
    const enabled = createToolHandlerRegistry({ webSearch: createConfig() })
    expect(enabled.hasHandler('reverse_image_search')).toBe(true)
    expect(enabled.getToolDefinitions().map((d) => d.function.name)).toContain('reverse_image_search')

    const disabled = createToolHandlerRegistry({
      webSearch: createConfig({ enabled: false }),
    })
    expect(disabled.hasHandler('reverse_image_search')).toBe(false)

    const noKey = createToolHandlerRegistry({
      webSearch: createConfig({ apiKeys: {} }),
    })
    expect(noKey.hasHandler('reverse_image_search')).toBe(false)

    const notEnabledEngine = createToolHandlerRegistry({
      webSearch: createConfig({ engines: ['tavily'], apiKeys: { deepseek: 'ds-key', tavily: 'tv-key' } }),
    })
    expect(notEnabledEngine.hasHandler('reverse_image_search')).toBe(false)
  })

  it('sends user_image_index base64 to DeepSeek image_to_image without leaking base64 in events', async () => {
    const fetchMock = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      expect(String(input)).toBe(DEEPSEEK_SEARCH_ENDPOINT)
      const body = JSON.parse(String(init?.body))
      expect(body).toEqual({
        type: 'image_to_image',
        query: '同款手表',
        count: 4,
        need_content: false,
        image: { base64: 'aGVsbG8=' },
      })
      return jsonResponse({
        type: 'image_to_image',
        results: [
          {
            rerank_score: 2.8,
            title: '原图页面',
            url: 'https://example.com/watch',
            snippet: 's',
            summary: '找到匹配手表',
            content: [],
            image: {
              image_alt: '手表',
              url: 'https://ds-temp.example.com/watch',
              thumbnail_url: 'https://ds-temp.example.com/watch-thumb',
              originurl: 'https://origin.example.com/watch.png',
            },
          },
        ],
      })
    }) as jest.MockedFunction<typeof fetch>
    global.fetch = fetchMock

    const handler = new ReverseImageSearchToolHandler(createConfig())
    const sendToolEvent = jest.fn()
    const result = await handler.handle(
      { id: 'call-1' },
      { query: '同款手表' },
      createContext({
        sendToolEvent,
        userImages: [{ mime: 'image/png', data: 'aGVsbG8=' }],
      }),
    )

    const payload = JSON.parse(result.message.content)
    expect(payload.hits).toHaveLength(1)
    expect(payload.hits[0]).toMatchObject({
      title: '原图页面',
      imageUrl: 'https://ds-temp.example.com/watch',
      thumbnailUrl: 'https://ds-temp.example.com/watch-thumb',
      originImageUrl: 'https://origin.example.com/watch.png',
      imageAlt: '手表',
      rerankScore: 2.8,
    })
    // 工具事件与返回结果不得包含 base64 原文
    expect(JSON.stringify(sendToolEvent.mock.calls)).not.toContain('aGVsbG8=')
    expect(result.message.content).not.toContain('aGVsbG8=')
  })

  it('supports image_url with region and rejects conflicting or missing image inputs', async () => {
    const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body))
      expect(body).toEqual({
        type: 'image_to_image',
        count: 2,
        need_content: false,
        image: {
          url: 'https://example.com/a.webp',
          region: { x_min: 0.2, y_min: 0.2, x_max: 0.8, y_max: 0.8 },
        },
      })
      return jsonResponse({ type: 'image_to_image', results: [] })
    }) as jest.MockedFunction<typeof fetch>
    global.fetch = fetchMock

    const handler = new ReverseImageSearchToolHandler(createConfig())
    const sendToolEvent = jest.fn()
    const okResult = await handler.handle(
      { id: 'call-2' },
      {
        image_url: 'https://example.com/a.webp',
        region: { x_min: 0.2, y_min: 0.2, x_max: 0.8, y_max: 0.8 },
        count: 2,
      },
      createContext({ sendToolEvent }),
    )
    expect(JSON.parse(okResult.message.content).hits).toEqual([])
    expect(JSON.stringify(sendToolEvent.mock.calls)).not.toContain('https://example.com/a.webp')

    const conflict = await handler.handle(
      { id: 'call-3' },
      { image_url: 'https://example.com/a.webp', user_image_index: 1 },
      createContext({ userImages: [{ mime: 'image/png', data: 'aGVsbG8=' }] }),
    )
    expect(JSON.parse(conflict.message.content).errorCode).toBe('INVALID_REQUEST')

    const noImage = await handler.handle({ id: 'call-4' }, {}, createContext({ userImages: [] }))
    expect(JSON.parse(noImage.message.content).errorCode).toBe('INVALID_REQUEST')

    const oob = await handler.handle(
      { id: 'call-5' },
      { user_image_index: 2 },
      createContext({ userImages: [{ mime: 'image/png', data: 'aGVsbG8=' }] }),
    )
    expect(JSON.parse(oob.message.content).errorCode).toBe('INVALID_REQUEST')

    const unsupportedMime = await handler.handle(
      { id: 'call-6' },
      { user_image_index: 1 },
      createContext({ userImages: [{ mime: 'image/svg+xml', data: 'PHN2Zz4=' }] }),
    )
    expect(JSON.parse(unsupportedMime.message.content).errorCode).toBe('INVALID_REQUEST')
  })

  it.each([1.5, '1 extra', null])('does not select an attachment for invalid index %s', async (index) => {
    const fetchMock = jest.fn(async () => jsonResponse({ type: 'image_to_image', results: [] }))
    global.fetch = fetchMock
    const handler = new ReverseImageSearchToolHandler(createConfig())
    const result = await handler.handle({ id: 'invalid-index' }, { user_image_index: index }, createContext({
      userImages: [{ mime: 'image/png', data: 'aGVsbG8=' }],
    }))

    expect(fetchMock).not.toHaveBeenCalled()
    expect(JSON.parse(result.message.content).retrievalOutcome.reason).toBe('invalid_request')
  })

  it('does not attribute a malformed attachment to a DeepSeek outage', async () => {
    const fetchMock = jest.fn()
    global.fetch = fetchMock
    const handler = new ReverseImageSearchToolHandler(createConfig())
    const result = await handler.handle({ id: 'invalid-image' }, {}, createContext({
      userImages: [{ mime: 'image/png', data: 'invalid image bytes' }],
      connectionId: 123,
    }))

    expect(fetchMock).not.toHaveBeenCalled()
    expect(JSON.parse(result.message.content)).toMatchObject({
      errorCode: 'INVALID_IMAGE',
      retrievalOutcome: { reason: 'invalid_request', retryable: false },
    })
  })

  it('classifies request timeout as TIMEOUT with timeout outcome', async () => {
    global.fetch = jest.fn(
      (_input: RequestInfo | URL, init?: RequestInit) =>
        new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
          })
        }),
    ) as typeof fetch

    const handler = new ReverseImageSearchToolHandler(
      createConfig({ parallelTimeoutMs: 1000 }),
    )
    const result = await handler.handle(
      { id: 'call-timeout' },
      { image_url: 'https://example.com/a.webp' },
      createContext({ connectionId: 9999 }),
    )
    const payload = JSON.parse(result.message.content)
    expect(payload.errorCode).toBe('TIMEOUT')
    expect(payload.retrievalOutcome.status).toBe('timeout')
  }, 5000)
})
