import {
  convertChatCompletionsRequestToResponses,
  extractOpenAIResponsesStreamEvent,
  extractReplayableReasoningItemsFromResponsesOutput,
  extractReplayableResponsesItemsFromOutput,
} from '../openai-responses'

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
              status: 'completed',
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
        summary: [],
        content: [{ type: 'reasoning_text', text: 'thought content' }],
      },
      { type: 'reasoning', id: 'rs_2', summary: [], encrypted_content: 'enc_payload' },
      {
        type: 'reasoning',
        id: 'rs_empty',
        summary: [{ type: 'summary_text', text: 'summary only' }],
      },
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

describe('extractReplayableReasoningItemsFromResponsesOutput', () => {
  it('保留仅 id/summary 的 OpenAI 已存储 reasoning item，并补齐空 summary 数组', () => {
    const items = extractReplayableReasoningItemsFromResponsesOutput([
      {
        type: 'reasoning',
        id: 'rs_stored',
        status: 'completed',
        summary: [{ type: 'summary_text', text: '摘要' }],
      },
      { type: 'reasoning', id: 'rs_id_only', summary: [] },
      { type: 'reasoning', id: 'rs_missing_summary' },
      { type: 'reasoning', summary: [{ type: 'summary_text', text: 'no id' }] },
    ])

    expect(items).toEqual([
      {
        type: 'reasoning',
        id: 'rs_stored',
        summary: [{ type: 'summary_text', text: '摘要' }],
      },
      { type: 'reasoning', id: 'rs_id_only', summary: [] },
      { type: 'reasoning', id: 'rs_missing_summary', summary: [] },
    ])
  })

  it('保留 DeepSeek 明文 reasoning，不附加其不支持的 summary 字段', () => {
    const items = extractReplayableReasoningItemsFromResponsesOutput([
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: '明文思考' }] },
      { type: 'reasoning', id: 'rs_plain', content: '纯文本思考' },
    ])

    expect(items).toEqual([
      { type: 'reasoning', content: [{ type: 'reasoning_text', text: '明文思考' }] },
      { type: 'reasoning', id: 'rs_plain', summary: [], content: '纯文本思考' },
    ])
  })
})

describe('extractReplayableResponsesItemsFromOutput', () => {
  it('按输出顺序保留 reasoning、assistant message 与 function_call', () => {
    const items = extractReplayableResponsesItemsFromOutput([
      { type: 'reasoning', id: 'rs_a', summary: [{ type: 'summary_text', text: 'A' }] },
      {
        type: 'message',
        role: 'assistant',
        id: 'msg_1',
        status: 'completed',
        phase: 'commentary',
        content: [{ type: 'output_text', text: '先查 A', annotations: [] }],
      },
      {
        type: 'function_call',
        id: 'fc_a',
        call_id: 'call_a',
        name: 'web_search',
        arguments: '{"query":"a"}',
        status: 'completed',
      },
      {
        type: 'reasoning',
        id: 'rs_b',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'B' }],
        encrypted_content: 'enc_b',
      },
      {
        type: 'function_call',
        id: 'fc_b',
        call_id: 'call_b',
        name: 'web_search',
        arguments: '{"query":"b"}',
      },
    ])

    expect(items).toEqual([
      { type: 'reasoning', id: 'rs_a', summary: [{ type: 'summary_text', text: 'A' }] },
      {
        type: 'message',
        role: 'assistant',
        phase: 'commentary',
        content: [{ type: 'output_text', text: '先查 A', annotations: [] }],
      },
      {
        type: 'function_call',
        call_id: 'call_a',
        name: 'web_search',
        arguments: '{"query":"a"}',
      },
      {
        type: 'reasoning',
        id: 'rs_b',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'B' }],
        encrypted_content: 'enc_b',
      },
      {
        type: 'function_call',
        call_id: 'call_b',
        name: 'web_search',
        arguments: '{"query":"b"}',
      },
    ])
  })

  it('转换器按 responses_replay_items 保序交错回放 reasoning 与并行 function_call', () => {
    const replayItems = extractReplayableResponsesItemsFromOutput([
      { type: 'reasoning', id: 'rs_a', summary: [{ type: 'summary_text', text: 'A' }] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '先查 A', annotations: [] }],
      },
      { type: 'function_call', call_id: 'call_a', name: 'web_search', arguments: '{"query":"a"}' },
      { type: 'reasoning', id: 'rs_b', summary: [], content: [{ type: 'reasoning_text', text: 'B' }] },
      { type: 'function_call', call_id: 'call_b', name: 'web_search', arguments: '{"query":"b"}' },
    ])
    const result = convertChatCompletionsRequestToResponses({
      model: 'deepseek-v4.1-flash',
      messages: [
        { role: 'user', content: '并行查' },
        {
          role: 'assistant',
          content: '先查 A',
          tool_calls: [
            {
              id: 'call_a',
              type: 'function',
              function: { name: 'web_search', arguments: '{"query":"a"}' },
            },
            {
              id: 'call_b',
              type: 'function',
              function: { name: 'web_search', arguments: '{"query":"b"}' },
            },
          ],
          responses_replay_items: replayItems,
        },
        { role: 'tool', tool_call_id: 'call_a', content: 'A' },
        { role: 'tool', tool_call_id: 'call_b', content: 'B' },
      ],
    })

    expect(result.input).toEqual([
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '并行查' }] },
      { type: 'reasoning', id: 'rs_a', summary: [{ type: 'summary_text', text: 'A' }] },
      {
        type: 'message',
        role: 'assistant',
        content: [{ type: 'output_text', text: '先查 A', annotations: [] }],
      },
      { type: 'function_call', call_id: 'call_a', name: 'web_search', arguments: '{"query":"a"}' },
      { type: 'reasoning', id: 'rs_b', summary: [], content: [{ type: 'reasoning_text', text: 'B' }] },
      { type: 'function_call', call_id: 'call_b', name: 'web_search', arguments: '{"query":"b"}' },
      { type: 'function_call_output', call_id: 'call_a', output: 'A' },
      { type: 'function_call_output', call_id: 'call_b', output: 'B' },
    ])
  })
})

describe('extractOpenAIResponsesStreamEvent', () => {
  it('提取文本/推理增量与 completed/failed/incomplete 终止事件', () => {
    expect(
      extractOpenAIResponsesStreamEvent({ type: 'response.output_text.delta', delta: '正文' }),
    ).toEqual({ kind: 'delta', contentDelta: '正文' })
    expect(
      extractOpenAIResponsesStreamEvent({
        type: 'response.reasoning_summary_text.delta',
        delta: '摘要',
      }),
    ).toEqual({ kind: 'delta', reasoningDelta: '摘要' })
    expect(
      extractOpenAIResponsesStreamEvent({
        type: 'response.reasoning_text.delta',
        delta: '明文思考',
      }),
    ).toEqual({ kind: 'delta', reasoningDelta: '明文思考' })

    const usage = { input_tokens: 1, output_tokens: 2, total_tokens: 3 }
    const failedResponse = { status: 'failed', error: { code: 'server_error' }, usage }
    expect(
      extractOpenAIResponsesStreamEvent({ type: 'response.failed', response: failedResponse }),
    ).toEqual({ kind: 'done', status: 'failed', response: failedResponse, usage })
    const incompleteResponse = {
      status: 'incomplete',
      incomplete_details: { reason: 'max_output_tokens' },
    }
    expect(
      extractOpenAIResponsesStreamEvent({
        type: 'response.incomplete',
        response: incompleteResponse,
      }),
    ).toEqual({
      kind: 'done',
      status: 'incomplete',
      response: incompleteResponse,
      usage: null,
    })
    expect(
      extractOpenAIResponsesStreamEvent({ type: 'response.output_item.done', item: { type: 'reasoning' } }),
    ).toEqual({ kind: 'ignored' })
    expect(extractOpenAIResponsesStreamEvent({ type: 'choices', choices: [] })).toBeNull()
  })
})
