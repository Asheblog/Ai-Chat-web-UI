import { NonStreamFallbackService } from '../non-stream-fallback-service'

describe('NonStreamFallbackService', () => {
  it('replays historical inline images in the Gemini fallback and reads native response text', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: '是松树。' }] } }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
    })))
    const service = new NonStreamFallbackService({ fetchImpl })
    const messages = [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aGk=' } }] },
      { role: 'user', content: '是什么树？' },
    ]

    const result = await service.execute({
      provider: 'google_genai', baseUrl: 'https://provider.example', modelRawId: 'gemini',
      messagesPayload: messages, requestData: { messages, stream: true },
      authHeader: {}, extraHeaders: {}, timeoutMs: 1000,
    })

    expect(fetchImpl.mock.calls[0][0]).toBe('https://provider.example/models/gemini:generateContent')
    expect(JSON.parse(fetchImpl.mock.calls[0][1].body)).toEqual({
      contents: [
        { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'aGk=' } }] },
        { role: 'user', parts: [{ text: '是什么树？' }] },
      ],
      generationConfig: {},
    })
    expect(result).toMatchObject({ text: '是松树。', usage: { totalTokenCount: 25 } })
  })
  it('returns null on non-ok response', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(new Response('err', { status: 500 }))
    const service = new NonStreamFallbackService({ fetchImpl })
    const result = await service.execute({
      provider: 'openai',
      baseUrl: 'http://api',
      modelRawId: 'gpt',
      messagesPayload: [],
      requestData: { foo: 'bar' },
      authHeader: {},
      extraHeaders: {},
      timeoutMs: 1000,
    })
    expect(result).toBeNull()
  })

  it('returns text and reasoning when successful', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [
            { message: { content: 'hello', reasoning_content: 'think' } },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 2 },
        }),
        { status: 200 },
      ),
    )
    const service = new NonStreamFallbackService({ fetchImpl, logger: { warn: jest.fn() } })
    const result = await service.execute({
      provider: 'openai',
      baseUrl: 'http://api',
      modelRawId: 'gpt',
      messagesPayload: [],
      requestData: { foo: 'bar' },
      authHeader: { Authorization: 'Bearer x' },
      extraHeaders: {},
      timeoutMs: 1000,
    })
    expect(fetchImpl).toHaveBeenCalled()
    expect(result?.text).toBe('hello')
    expect(result?.reasoning).toBe('think')
    expect(result?.usage).toEqual({ prompt_tokens: 1, completion_tokens: 2 })
  })

  it.each(['azure_openai', 'ollama', 'unknown'])('never fetches a retired or unknown provider: %s', async (provider) => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), { status: 200 }))
    const service = new NonStreamFallbackService({ fetchImpl })
    const result = await service.execute({
      provider: provider as any,
      baseUrl: 'https://provider.example',
      modelRawId: 'llm',
      messagesPayload: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      requestData: {},
      authHeader: {},
      extraHeaders: {},
      timeoutMs: 1000,
    })
    expect(result).toBeNull()
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})
jest.mock('../../../../utils/providers', () => ({
  ...jest.requireActual('../../../../utils/providers'),
  convertOpenAIReasoningPayload: jest.fn((body: any) => ({ ...body, converted: true })),
}))
