import {
  adaptProviderResponse,
  convertAnthropicMessageToChatCompletion,
  convertChatCompletionsRequestToAnthropic,
  convertAnthropicSseChunk,
  createAnthropicSseState,
  createAnthropicSseToOpenAIStream,
  finishAnthropicSse,
  readProviderJson,
} from '../anthropic'

const dataFrames = (raw: string): any[] =>
  raw
    .split('\n\n')
    .map((frame) => frame.trim())
    .filter(Boolean)
    .map((frame) => frame.replace(/^data: /, ''))
    .filter((data) => data !== '[DONE]')
    .map((data) => JSON.parse(data))

describe('convertChatCompletionsRequestToAnthropic', () => {
  it('converts system, messages, images, tools and thinking', () => {
    const body = convertChatCompletionsRequestToAnthropic({
      model: 'claude-opus-5-5',
      temperature: 1.4,
      max_tokens: 2000,
      stream: true,
      messages: [
        { role: 'system', content: 'S1' },
        { role: 'system', content: [{ type: 'text', text: 'S2' }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'describe' },
            { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
          ],
        },
        {
          role: 'assistant',
          content: 'calling',
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'search', arguments: '{"q":"x"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'result-1' },
        { role: 'tool', tool_call_id: 'call_2', content: 'result-2' },
      ],
      tools: [
        {
          type: 'function',
          function: {
            name: 'search',
            description: 'Search the web',
            parameters: {
              type: 'object',
              properties: { q: { type: 'string' } },
              required: ['q'],
            },
          },
        },
      ],
      tool_choice: 'auto',
      reasoning_effort: 'medium',
    })

    expect(body.model).toBe('claude-opus-5-5')
    expect(body.system).toEqual([
      { type: 'text', text: 'S1\n\nS2', cache_control: { type: 'ephemeral' } },
    ])
    expect(body.stream).toBe(true)
    expect(body.temperature).toBe(1)
    expect(body.max_tokens).toBe(2000)
    expect(body.reasoning_effort).toBeUndefined()
    expect(body.thinking).toBeUndefined()
    expect(body.output_config).toEqual({ effort: 'medium' })
    expect(body.messages[0]).toEqual({
      role: 'user',
      content: [
        { type: 'text', text: 'describe' },
        {
          type: 'image',
          source: { type: 'base64', media_type: 'image/png', data: 'AAAA' },
        },
      ],
    })
    expect(body.messages[1]).toEqual({
      role: 'assistant',
      content: [
        { type: 'text', text: 'calling' },
        { type: 'tool_use', id: 'call_1', name: 'search', input: { q: 'x' }, cache_control: { type: 'ephemeral' } },
      ],
    })
    expect(body.messages[2]).toEqual({
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: 'result-1' },
        { type: 'tool_result', tool_use_id: 'call_2', content: 'result-2', cache_control: { type: 'ephemeral' } },
      ],
    })
    expect(body.tools).toEqual([
      {
        name: 'search',
        description: 'Search the web',
        input_schema: {
          type: 'object',
          properties: { q: { type: 'string' } },
          required: ['q'],
        },
        cache_control: { type: 'ephemeral' },
      },
    ])
    expect(body.tool_choice).toEqual({ type: 'auto' })
  })

  it('nests webpage images inside the matching tool result, not beside user content', () => {
    const sourceUrl = 'https://example.com/story'
    const imageUrl = 'https://example.com/picture.png'
    const body = convertChatCompletionsRequestToAnthropic({
      messages: [
        { role: 'user', content: 'Read this story.' },
        {
          role: 'assistant',
          tool_calls: [{ id: 'call_story', function: { name: 'read_url', arguments: '{}' } }],
        },
        {
          role: 'tool', tool_call_id: 'call_story', content: 'Article text',
          imageEvidence: {
            kind: 'page',
            images: [{ sourceUrl, title: 'A news story', imageUrl, dataUrl: 'data:image/png;base64,YQ==' }],
          },
        },
      ],
    })

    expect(body.messages).toHaveLength(3)
    expect(body.messages[2]).toEqual({
      role: 'user',
      content: [{
        type: 'tool_result', tool_use_id: 'call_story', content: [
          { type: 'text', text: 'Article text' },
          { type: 'text', text: expect.stringContaining('标题：A news story\n来源 URL：' + sourceUrl + '\n图片地址：' + imageUrl) },
          { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'YQ==' } },
        ],
        cache_control: { type: 'ephemeral' },
      }],
    })
  })

  it('sends effort through output_config instead of the deprecated thinking budget', () => {
    const body = convertChatCompletionsRequestToAnthropic({
      model: 'claude-opus-5-5',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'max',
    })
    expect(body.max_tokens).toBe(1024)
    expect(body.thinking).toBeUndefined()
    expect(body.output_config).toEqual({ effort: 'max' })
  })

  it('keeps an explicitly requested thinking budget below max_tokens', () => {
    const body = convertChatCompletionsRequestToAnthropic({
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
      thinking: { type: 'enabled', budget_tokens: 2048 },
    })
    expect(body.max_tokens).toBeGreaterThan(body.thinking.budget_tokens)
    expect(body.output_config).toBeUndefined()
  })

  it('never sends effort to a model outside the official support list', () => {
    const legacy = convertChatCompletionsRequestToAnthropic({
      model: 'claude-sonnet-4-5',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'high',
    })
    expect(legacy.output_config).toBeUndefined()
    expect(legacy.thinking).toBeUndefined()
  })

  it('drops a level the target model does not expose', () => {
    const body = convertChatCompletionsRequestToAnthropic({
      model: 'claude-opus-4-6',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'xhigh',
    })
    expect(body.output_config).toBeUndefined()
    expect(body.thinking).toBeUndefined()
  })

  it('drops effort values Anthropic cannot express', () => {
    const body = convertChatCompletionsRequestToAnthropic({
      model: 'claude-opus-5-5',
      max_tokens: 1024,
      messages: [{ role: 'user', content: 'hi' }],
      reasoning_effort: 'none',
    })
    expect(body.output_config).toBeUndefined()
    expect(body.thinking).toBeUndefined()
  })

  it('maps http image urls to url image sources', () => {
    const body = convertChatCompletionsRequestToAnthropic({
      model: 'claude-sonnet-4-5',
      messages: [
        {
          role: 'user',
          content: [{ type: 'image_url', image_url: { url: 'https://example.com/a.png' } }],
        },
      ],
    })
    expect(body.messages[0].content[0]).toEqual({
      type: 'image',
      source: { type: 'url', url: 'https://example.com/a.png' },
    })
  })
})

describe('convertAnthropicMessageToChatCompletion', () => {
  it('maps content blocks, tool calls, stop reason and usage', () => {
    const json = convertAnthropicMessageToChatCompletion({
      id: 'msg_1',
      model: 'claude-sonnet-4-5',
      content: [
        { type: 'thinking', thinking: 'deep thought' },
        { type: 'text', text: 'hello' },
        { type: 'tool_use', id: 'toolu_1', name: 'search', input: { q: 'x' } },
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3 },
    })

    expect(json.id).toBe('msg_1')
    expect(json.object).toBe('chat.completion')
    expect(json.choices[0].message.content).toBe('hello')
    expect(json.choices[0].message.reasoning_content).toBe('deep thought')
    expect(json.choices[0].message.tool_calls).toEqual([
      {
        id: 'toolu_1',
        type: 'function',
        function: { name: 'search', arguments: '{"q":"x"}' },
      },
    ])
    expect(json.choices[0].finish_reason).toBe('tool_calls')
    expect(json.usage).toEqual({
      prompt_tokens: 13,
      completion_tokens: 5,
      total_tokens: 18,
      prompt_tokens_details: { cached_tokens: 3 },
      cache_read_input_tokens: 3,
    })
  })

  it('preserves cache_creation_input_tokens alongside cache_read_input_tokens', () => {
    const json = convertAnthropicMessageToChatCompletion({
      type: 'message',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: {
        input_tokens: 10,
        output_tokens: 4,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 60,
      },
    })
    expect(json.usage).toEqual({
      prompt_tokens: 100,
      completion_tokens: 4,
      total_tokens: 104,
      prompt_tokens_details: { cached_tokens: 30 },
      cache_read_input_tokens: 30,
      cache_creation_input_tokens: 60,
    })
  })

  it('maps end_turn to stop and leaves already-openai payloads untouched', () => {
    const openai = { choices: [{ message: { role: 'assistant', content: 'ok' } }] }
    expect(convertAnthropicMessageToChatCompletion(openai)).toBe(openai)
    const json = convertAnthropicMessageToChatCompletion({
      type: 'message',
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 2 },
    })
    expect(json.choices[0].finish_reason).toBe('stop')
  })
})

describe('anthropic SSE to OpenAI chunks', () => {
  it('converts text, thinking, tool input deltas, usage and done marker', () => {
    const state = createAnthropicSseState()
    let output = ''
    output += convertAnthropicSseChunk(
      [
        'event: message_start',
        'data: {"type":"message_start","message":{"id":"msg_1","model":"claude-sonnet-4-5","usage":{"input_tokens":12,"output_tokens":1}}}',
        '',
        '',
      ].join('\n'),
      state,
    )
    output += convertAnthropicSseChunk(
      [
        'event: content_block_start',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi"}}',
        '',
        'event: content_block_start',
        'data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"search","input":{}}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"x\\"}"}}',
        '',
        'event: content_block_delta',
        'data: {"type":"content_block_delta","index":2,"delta":{"type":"thinking_delta","thinking":"why"}}',
        '',
        '',
      ].join('\n'),
      state,
    )
    output += convertAnthropicSseChunk(
      [
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
        '',
      ].join('\n'),
      state,
    )
    output += finishAnthropicSse(state)

    expect(output).toContain('data: [DONE]')
    const frames = dataFrames(output)
    expect(frames[0].choices[0].delta.role).toBe('assistant')
    expect(frames.some((frame) => frame.choices?.[0]?.delta?.content === 'Hi')).toBe(true)
    expect(frames.some((frame) => frame.choices?.[0]?.delta?.reasoning_content === 'why')).toBe(true)
    const toolDelta = frames
      .flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls || [])
      .find((call: any) => call.id === 'toolu_1')
    expect(toolDelta).toMatchObject({
      index: 0,
      id: 'toolu_1',
      type: 'function',
      function: { name: 'search' },
    })
    const argumentDelta = frames
      .flatMap((frame) => frame.choices?.[0]?.delta?.tool_calls || [])
      .map((call: any) => call.function?.arguments || '')
      .join('')
    expect(argumentDelta).toContain('{"q":"x"}')
    const final = frames[frames.length - 1]
    expect(final.choices[0].finish_reason).toBe('tool_calls')
    expect(final.usage).toEqual({ prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 })
  })

  it('merges cache_read_input_tokens and cache_creation_input_tokens across message_start and message_delta', () => {
    const state = createAnthropicSseState()
    let output = ''
    output += convertAnthropicSseChunk(
      [
        'event: message_start',
        'data: {"type":"message_start","message":{"id":"msg_2","model":"claude-sonnet-4-5","usage":{"input_tokens":10,"output_tokens":1,"cache_creation_input_tokens":120}}}',
        '',
        'event: message_delta',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":8,"cache_read_input_tokens":80}}',
        '',
        'event: message_stop',
        'data: {"type":"message_stop"}',
        '',
        '',
      ].join('\n'),
      state,
    )
    output += finishAnthropicSse(state)
    const frames = dataFrames(output)
    const final = frames[frames.length - 1]
    expect(final.usage).toEqual({
      prompt_tokens: 210,
      completion_tokens: 8,
      total_tokens: 218,
      prompt_tokens_details: { cached_tokens: 80 },
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 120,
    })
  })
})

describe('adaptProviderResponse', () => {
  it('converts a JSON response even when stream was requested', async () => {
    const upstream = new Response(
      JSON.stringify({
        id: 'msg_json',
        type: 'message',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
    const adapted = await adaptProviderResponse(upstream, 'anthropic', true)
    const json: any = await adapted.json()
    expect(json.choices[0].message.content).toBe('ok')
    expect(adapted.headers.get('content-length')).toBeNull()
  })
})

describe('Anthropic thinking blocks', () => {
  it('replays signed thinking blocks before text and tool_use', () => {
    const body = convertChatCompletionsRequestToAnthropic({
      model: 'claude-sonnet-4-5',
      messages: [
        {
          role: 'assistant',
          content: 'answer',
          reasoning_content: 'thought',
          thinking_blocks: [
            { type: 'thinking', thinking: 'thought', signature: 'sig-1' },
          ],
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'search', arguments: '{"q":"x"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' },
      ],
    })

    expect(body.messages[0].content).toEqual([
      { type: 'thinking', thinking: 'thought', signature: 'sig-1' },
      { type: 'text', text: 'answer' },
      { type: 'tool_use', id: 'call_1', name: 'search', input: { q: 'x' }, cache_control: { type: 'ephemeral' } },
    ])
  })

  it('never places cache_control on thinking/redacted_thinking or empty blocks and limits total <= 4', () => {
    const body = convertChatCompletionsRequestToAnthropic({
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'system', content: 'System prompt' },
        { role: 'user', content: 'First question' },
        {
          role: 'assistant',
          content: '',
          thinking_blocks: [
            { type: 'thinking', thinking: 'internal', signature: 'sig-2' },
            { type: 'redacted_thinking', data: 'enc' },
          ],
        },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Follow up question' },
            { type: 'text', text: '[当前时间: 2026-12-02 21:00 (UTC+08:00)]' },
          ],
        },
      ],
      tools: [
        { type: 'function', function: { name: 'tool_a', parameters: { type: 'object', properties: {} } } },
        { type: 'function', function: { name: 'tool_b', parameters: { type: 'object', properties: {} } } },
      ],
    })

    // thinking-only assistant message must not receive cache_control
    expect(body.messages[1].content[0].cache_control).toBeUndefined()
    expect(body.messages[1].content[1].cache_control).toBeUndefined()
    // earlier cacheable message (messages[0]) receives prior breakpoint
    expect(body.messages[0].content[0].cache_control).toEqual({ type: 'ephemeral' })
    // last user message marks block before [当前时间: ...]
    expect(body.messages[2].content[0].cache_control).toEqual({ type: 'ephemeral' })
    expect(body.messages[2].content[1].cache_control).toBeUndefined()
    // tools only marks last tool
    expect(body.tools[0].cache_control).toBeUndefined()
    expect(body.tools[1].cache_control).toEqual({ type: 'ephemeral' })
    // total cache_control count <= 4
    const count = JSON.stringify(body).match(/"cache_control":/g)?.length ?? 0
    expect(count).toBeLessThanOrEqual(4)
  })

  it('skips all cache_control annotations when prompt_cache is false', () => {
    const body = convertChatCompletionsRequestToAnthropic({
      model: 'claude-sonnet-4-5',
      prompt_cache: false,
      messages: [
        { role: 'system', content: 'Sys' },
        { role: 'user', content: 'U1' },
        { role: 'assistant', content: 'A1' },
        { role: 'user', content: [{ type: 'text', text: 'U2' }, { type: 'text', text: '[当前时间: 2026-12-02 21:00 (UTC+08:00)]' }] },
      ],
      tools: [
        { type: 'function', function: { name: 'search', parameters: { type: 'object', properties: {} } } },
      ],
    })

    expect(body.system).toEqual([{ type: 'text', text: 'Sys' }])
    expect(JSON.stringify(body)).not.toContain('cache_control')
  })

  it('keeps tools and sets tool_choice={type:none} when tool_choice is none', () => {
    const body = convertChatCompletionsRequestToAnthropic({
      model: 'claude-sonnet-4-5',
      messages: [{ role: 'user', content: 'summarize' }],
      tools: [
        { type: 'function', function: { name: 'search', parameters: { type: 'object', properties: {} } } },
      ],
      tool_choice: 'none',
    })

    expect(body.tools).toHaveLength(1)
    expect(body.tool_choice).toEqual({ type: 'none' })
  })

  it('keeps signed thinking blocks from a non-stream response', () => {
    const json = convertAnthropicMessageToChatCompletion({
      content: [
        { type: 'thinking', thinking: 'thought', signature: 'sig-1' },
        { type: 'text', text: 'ok' },
      ],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    })
    expect(json.choices[0].message.thinking_blocks).toEqual([
      { type: 'thinking', thinking: 'thought', signature: 'sig-1' },
    ])
  })

  it('captures thinking signatures and exposes them on the final stream chunk', () => {
    const state = createAnthropicSseState()
    let output = ''
    output += convertAnthropicSseChunk(
      [
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking"}}',
        '',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"thought"}}',
        '',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig-1"}}',
        '',
        'data: {"type":"content_block_stop","index":0}',
        '',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}',
        '',
        'data: {"type":"message_stop"}',
        '',
        '',
      ].join('\n'),
      state,
    )
    output += finishAnthropicSse(state)
    const frames = dataFrames(output)
    const final = frames[frames.length - 1]
    expect(final.anthropic_thinking_blocks).toEqual([
      { type: 'thinking', thinking: 'thought', signature: 'sig-1' },
    ])
  })
})

describe('provider response helpers', () => {
  it('reads JSON from a response-like object without json()', async () => {
    const json = await readProviderJson<any>(
      {
        text: async () =>
          JSON.stringify({
            content: [{ type: 'text', text: 'ok' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 1, output_tokens: 1 },
          }),
      },
      'anthropic',
    )
    expect(json.choices[0].message.content).toBe('ok')
  })

  it('pipes Anthropic SSE through the transform stream', async () => {
    const encoder = new TextEncoder()
    const sse = [
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
      '',
      'data: {"type":"message_stop"}',
      '',
      '',
    ].join('\n')
    const upstream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(sse))
        controller.close()
      },
    })
    const text = await new Response(
      upstream.pipeThrough(createAnthropicSseToOpenAIStream()),
    ).text()
    expect(text).toContain('"content":"hi"')
    expect(text).toContain('data: [DONE]')
  })
})
