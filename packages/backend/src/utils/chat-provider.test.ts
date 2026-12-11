import { buildChatProviderRequest } from './chat-provider'
import { resolveToolProviderAdapter } from '../agent-runtime/provider-adapters'

describe('Responses conversation requests', () => {
  it.each([
    { format: 'string', answer: 'Water vapor condenses.' },
    { format: 'text parts', answer: [{ type: 'text', text: 'Water vapor condenses.' }] },
  ])('replays a previous answer ($format) when the user follows up', ({ answer }) => {
    const imageUrl = 'https://example.com/cloud.png'
    const request = buildChatProviderRequest({
      provider: 'openai_responses',
      baseUrl: 'https://provider.example/v1',
      rawModelId: 'model',
      stream: true,
      body: {
        messages: [
          { role: 'system', content: 'Keep it brief.' },
          { role: 'user', content: 'What causes rain?' },
          { role: 'assistant', content: answer },
          { role: 'assistant', content: '' },
          { role: 'user', content: [
            { type: 'text', text: 'Is this a rain cloud?' },
            { type: 'image_url', image_url: { url: imageUrl } },
          ] },
        ],
      },
    })

    expect(request.body.input).toEqual([
      { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'Keep it brief.' }] },
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'What causes rain?' }] },
      { type: 'message', role: 'assistant', content: [
        { type: 'output_text', text: 'Water vapor condenses.', annotations: [] },
      ] },
      { type: 'message', role: 'user', content: [
        { type: 'input_text', text: 'Is this a rain cloud?' },
        { type: 'input_image', detail: 'auto', image_url: imageUrl },
      ] },
    ])
  })
})

describe('retired provider rejection', () => {
  it.each(['azure_openai', 'ollama', 'unknown'])('rejects %s before constructing a request', (provider) => {
    expect(() => buildChatProviderRequest({
      provider: provider as any,
      baseUrl: 'https://provider.example',
      rawModelId: 'model',
      body: { messages: [] },
    })).toThrow('Unsupported provider')
  })

  it.each(['azure_openai', 'ollama', 'unknown'])('rejects %s tool adapters', (provider) => {
    expect(() => resolveToolProviderAdapter(provider)).toThrow('Unsupported provider')
  })

  it('builds an Anthropic messages request with sse stream mode', () => {
    const request = buildChatProviderRequest({
      provider: 'anthropic',
      baseUrl: 'https://api.anthropic.com/v1/',
      rawModelId: 'claude-sonnet-4-5',
      body: {
        messages: [
          { role: 'system', content: 'be brief' },
          { role: 'user', content: 'hi' },
        ],
        stream: true,
      },
      stream: true,
    })

    expect(request.url).toBe('https://api.anthropic.com/v1/messages')
    expect(request.streamMode).toBe('sse')
    expect(request.body).toMatchObject({
      model: 'claude-sonnet-4-5',
      system: [{ type: 'text', text: 'be brief', cache_control: { type: 'ephemeral' } }],
      stream: true,
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    })
  })

  it('accepts the anthropic tool adapter', () => {
    expect(() => resolveToolProviderAdapter('anthropic')).not.toThrow()
  })
})

describe('Google GenAI multimodal conversion', () => {
  const imageUrl = 'data:image/png;base64,aGlzdG9yaWM='

  it('requests SSE for streaming chat', () => {
    const request = buildChatProviderRequest({
      provider: 'google_genai',
      baseUrl: 'https://provider.example/v1beta',
      rawModelId: 'gemini',
      body: { messages: [{ role: 'user', content: '继续' }] },
      stream: true,
    })

    expect(request.url).toBe('https://provider.example/v1beta/models/gemini:streamGenerateContent?alt=sse')
    expect(request.streamMode).toBe('sse')
  })

  it('maps historical text plus base64 images to inlineData parts', () => {
    const request = buildChatProviderRequest({
      provider: 'google_genai',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      rawModelId: 'gemini-2.5-pro',
      stream: false,
      body: {
        messages: [
          { role: 'system', content: 'Keep it brief.' },
          { role: 'user', content: 'What causes rain?' },
          { role: 'assistant', content: 'Water vapor condenses.' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Is this a rain cloud?' },
              { type: 'image_url', image_url: { url: imageUrl } },
            ],
          },
        ],
      },
    })

    expect(request.body.systemInstruction).toEqual({ parts: [{ text: 'Keep it brief.' }] })
    expect(request.body.contents).toEqual([
      { role: 'user', parts: [{ text: 'What causes rain?' }] },
      { role: 'model', parts: [{ text: 'Water vapor condenses.' }] },
      {
        role: 'user',
        parts: [
          { text: 'Is this a rain cloud?' },
          { inlineData: { mimeType: 'image/png', data: 'aGlzdG9yaWM=' } },
        ],
      },
    ])
  })

  it('keeps image-only turns image-only and degrades remote URLs to text refs', () => {
    const request = buildChatProviderRequest({
      provider: 'google_genai',
      baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      rawModelId: 'gemini-2.5-pro',
      stream: false,
      body: {
        messages: [
          { role: 'user', content: [{ type: 'image_url', image_url: { url: imageUrl } }] },
          {
            role: 'user',
            content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }],
          },
        ],
      },
    })

    expect(request.body.contents).toEqual([
      { role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'aGlzdG9yaWM=' } }] },
      { role: 'user', parts: [{ text: '[image:https://example.com/a.png]' }] },
    ])
  })
})
