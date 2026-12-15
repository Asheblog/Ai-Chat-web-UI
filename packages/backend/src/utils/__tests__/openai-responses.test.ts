import { convertChatCompletionsRequestToResponses } from '../openai-responses'

describe('convertChatCompletionsRequestToResponses', () => {
  it('把 Chat Completions 嵌套 function tools 转成 Responses 顶层 name 形态', () => {
    const result = convertChatCompletionsRequestToResponses({
      model: 'deepseek-v4-flash',
      messages: [{ role: 'user', content: 'hi' }],
      stream: true,
      tools: [
        {
          type: 'function',
          function: {
            name: 'web_search',
            description: 'Search the web',
            parameters: {
              type: 'object',
              properties: { query: { type: 'string' } },
              required: ['query'],
            },
          },
        },
        {
          type: 'function',
          function: {
            name: 'read_url',
            description: 'Read a URL',
            parameters: { type: 'object', properties: { url: { type: 'string' } } },
            strict: false,
          },
        },
      ],
      tool_choice: { type: 'function', function: { name: 'web_search' } },
    })

    expect(result.tools).toEqual([
      {
        type: 'function',
        name: 'web_search',
        description: 'Search the web',
        parameters: {
          type: 'object',
          properties: { query: { type: 'string' } },
          required: ['query'],
        },
      },
      {
        type: 'function',
        name: 'read_url',
        description: 'Read a URL',
        parameters: { type: 'object', properties: { url: { type: 'string' } } },
        strict: false,
      },
    ])
    expect(result.tool_choice).toEqual({ type: 'function', name: 'web_search' })
    expect(result.tools[0]).not.toHaveProperty('function')
  })

  it('已是 Responses 形态或非 function 工具时保持可发送', () => {
    const result = convertChatCompletionsRequestToResponses({
      model: 'deepseek-v4-flash',
      messages: [{ role: 'user', content: 'hi' }],
      tools: [
        {
          type: 'function',
          name: 'already_flat',
          description: 'ok',
          parameters: { type: 'object', properties: {} },
        },
        { type: 'web_search' },
      ],
      tool_choice: 'auto',
    })

    expect(result.tools).toEqual([
      {
        type: 'function',
        name: 'already_flat',
        description: 'ok',
        parameters: { type: 'object', properties: {} },
      },
      { type: 'web_search' },
    ])
    expect(result.tool_choice).toBe('auto')
  })

  it('透传 prompt_cache_key、prompt_cache_retention 与 previous_response_id', () => {
    const withCache = convertChatCompletionsRequestToResponses({
      model: 'gpt-5',
      messages: [{ role: 'user', content: 'hi' }],
      prompt_cache_key: 'aichat:session:42',
      prompt_cache_retention: '24h',
      previous_response_id: 'resp_123',
    })

    expect(withCache.prompt_cache_key).toBe('aichat:session:42')
    expect(withCache.prompt_cache_retention).toBe('24h')
    expect(withCache.previous_response_id).toBe('resp_123')

    const withoutCache = convertChatCompletionsRequestToResponses({
      model: 'gpt-5',
      messages: [{ role: 'user', content: 'hi' }],
    })
    expect('prompt_cache_key' in withoutCache).toBe(false)
    expect('prompt_cache_retention' in withoutCache).toBe(false)
    expect('previous_response_id' in withoutCache).toBe(false)
  })

  it('回放自包含 reasoning item 到 function_call 之前，且不输出孤儿 reasoning item', () => {
    const result = convertChatCompletionsRequestToResponses({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'user', content: '查一下' },
        {
          role: 'assistant',
          content: '',
          reasoning_content: 'internal thought',
          responses_reasoning_items: [
            {
              type: 'reasoning',
              id: 'rs_1',
              status: 'completed',
              content: [{ type: 'reasoning_text', text: 'thought content' }],
            },
            {
              type: 'reasoning',
              id: 'rs_2',
              encrypted_content: 'enc_payload',
            },
            {
              type: 'reasoning',
              id: 'rs_empty',
              summary: [{ type: 'summary_text', text: 'summary only' }],
            },
          ],
          tool_calls: [
            {
              id: 'call_1',
              type: 'function',
              function: { name: 'web_search', arguments: '{"query":"q"}' },
            },
          ],
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'ok' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [],
          responses_reasoning_items: [
            { type: 'reasoning', id: 'rs_orphan', encrypted_content: 'orphan' },
          ],
        },
      ],
    })

    expect(result.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '查一下' }] },
      {
        type: 'reasoning',
        id: 'rs_1',
        content: [{ type: 'reasoning_text', text: 'thought content' }],
      },
      { type: 'reasoning', id: 'rs_2', encrypted_content: 'enc_payload' },
      {
        type: 'function_call',
        call_id: 'call_1',
        name: 'web_search',
        arguments: '{"query":"q"}',
      },
      { type: 'function_call_output', call_id: 'call_1', output: 'ok' },
    ])
  })
})
