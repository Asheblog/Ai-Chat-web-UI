import { fetchWithJinaReader } from '../jina-reader'

describe('Jina Reader cloud fallback', () => {
  test('parses JSON payload and sends optional Bearer key', async () => {
    const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>
      expect(headers.Accept).toBe('application/json')
      expect(headers['X-Return-Format']).toBe('markdown')
      expect(headers.Authorization).toBe('Bearer jina-secret')
      return new Response(
        JSON.stringify({
          data: {
            title: 'Example Article',
            url: 'https://example.com/article',
            content: '# Example Article\n\nThis is a long cloud rendered article body with enough characters.',
            description: 'Short summary',
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const result = await fetchWithJinaReader('https://example.com/article', {
      apiKey: 'jina-secret',
      maxContentLength: 10000,
      timeoutMs: 5000,
      fetchImpl: fetchMock as typeof fetch,
    })

    expect(fetchMock).toHaveBeenCalledWith(
      'https://r.jina.ai/https://example.com/article',
      expect.objectContaining({ method: 'GET' }),
    )
    expect(result.title).toBe('Example Article')
    expect(result.content).toContain('cloud rendered article body')
  })

  test('works without API key and parses plain markdown responses', async () => {
    const fetchMock = jest.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      const headers = (init?.headers || {}) as Record<string, string>
      expect(headers.Authorization).toBeUndefined()
      return new Response(
        'Title: Plain Page\n\nMarkdown content rendered by Jina Reader with plenty of visible words.',
        { status: 200, headers: { 'content-type': 'text/plain' } },
      )
    })

    const result = await fetchWithJinaReader('https://example.com/page', {
      maxContentLength: 10000,
      timeoutMs: 5000,
      fetchImpl: fetchMock as typeof fetch,
    })

    expect(result.content).toContain('Markdown content rendered by Jina Reader')
  })

  test('does not expose the upstream HTTP status text', async () => {
    const fetchMock = jest.fn(async () => new Response('Unauthorized', {
      status: 401,
      statusText: 'upstream diagnostic',
    }))

    await expect(
      fetchWithJinaReader('https://example.com/page', {
        apiKey: 'super-secret-key',
        maxContentLength: 10000,
        timeoutMs: 5000,
        fetchImpl: fetchMock as typeof fetch,
      }),
    ).rejects.toMatchObject({
      name: 'JinaReaderError',
      code: 'JINA_HTTP_ERROR',
      httpStatus: 401,
      message: 'Jina Reader HTTP 401',
    })
  })

  test('rejects a streamed body that exceeds the byte limit', async () => {
    await expect(fetchWithJinaReader('https://example.com/page', {
      maxContentLength: 10000,
      maxBodyBytes: 64,
      timeoutMs: 5000,
      fetchImpl: jest.fn(async () => new Response('a'.repeat(65))),
    })).rejects.toThrow('Response body is too large')
  })

  test('does not expose the upstream JSON error message', async () => {
    await expect(fetchWithJinaReader('https://example.com/page', {
      maxContentLength: 10000,
      timeoutMs: 5000,
      fetchImpl: jest.fn(async () => Response.json({ message: 'upstream diagnostic' })),
    })).rejects.toThrow('Jina Reader response missing content')
  })
})
