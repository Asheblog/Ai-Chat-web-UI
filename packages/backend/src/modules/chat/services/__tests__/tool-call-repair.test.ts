import {
  extractMissingFunctionCallOutputIds,
  pruneMissingToolCallReferences,
} from '../tool-call-repair'
import { convertChatCompletionsMessagesToResponsesInput } from '../../../../utils/openai-responses'

describe('tool-call-repair', () => {
  it('extracts call id from function_call_output mismatch error', () => {
    const error = new Error(
      'AI provider request failed (400): {"error":{"message":"No tool call found for function call output with call_id call_abc123."}}',
    )

    expect(extractMissingFunctionCallOutputIds(error)).toEqual(['call_abc123'])
  })

  it('prunes assistant tool_call and tool output for the same call id', () => {
    const messages: any[] = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '搜索今日新闻' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_good', type: 'function', function: { name: 'web_search', arguments: '{"query":"today"}' } },
          { id: 'call_bad', type: 'function', function: { name: 'web_search', arguments: '{}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_bad', name: 'web_search', content: '{"error":"Missing query parameter"}' },
      { role: 'tool', tool_call_id: 'call_good', name: 'web_search', content: '{"query":"today","hits":[]}' },
    ]

    const result = pruneMissingToolCallReferences(messages, ['call_bad'])

    expect(result.changed).toBe(true)
    expect(result.removedAssistantCalls).toBe(1)
    expect(result.removedToolMessages).toBe(1)
    expect(messages.some((msg) => msg?.role === 'tool' && msg?.tool_call_id === 'call_bad')).toBe(false)
    const assistant = messages.find((msg) => msg?.role === 'assistant' && Array.isArray(msg?.tool_calls))
    expect(assistant?.tool_calls).toHaveLength(1)
    expect(assistant?.tool_calls?.[0]?.id).toBe('call_good')
  })

  it.each([
    'call_one, call_two',
    "['call_one', 'call_two']",
  ])('collects every unpaired ID in one provider error: %s', (ids) => {
    const error = new Error('The following tool_call_ids did not have response messages: ' + ids + '.')
    const assistant = { role: 'assistant', content: null, tool_calls: [
      { id: 'call_one' }, { id: 'call_two' }, { id: 'call_good' },
    ] }
    const goodOutput = { role: 'tool', tool_call_id: 'call_good', content: 'ok' }
    const messages = [assistant, goodOutput]

    const result = pruneMissingToolCallReferences(messages, extractMissingFunctionCallOutputIds(error))

    expect(result.removedAssistantCalls).toBe(2)
    expect(messages).toEqual([{ ...assistant, tool_calls: [{ id: 'call_good' }] }, goodOutput])
  })

  it('returns unchanged when call id is absent', () => {
    const messages: any[] = [
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ]

    const result = pruneMissingToolCallReferences(messages, ['call_missing'])

    expect(result.changed).toBe(false)
    expect(result.removedAssistantCalls).toBe(0)
    expect(result.removedToolMessages).toBe(0)
    expect(messages).toHaveLength(2)
  })

  it('does not replay removed calls from the original Responses output', () => {
    const bad = { type: 'function_call', call_id: 'call_bad', name: 'web_search', arguments: '{}' }
    const good = { type: 'function_call', call_id: 'call_good', name: 'web_search', arguments: '{}' }
    const reasoning = { type: 'reasoning', content: 'search plan' }
    const messages = [
      { role: 'assistant', content: null, responses_replay_items: [reasoning, bad, good], tool_calls: [
        { id: bad.call_id, function: { name: bad.name, arguments: bad.arguments } },
        { id: good.call_id, function: { name: good.name, arguments: good.arguments } },
      ] },
      { role: 'tool', tool_call_id: good.call_id, content: 'ok' },
    ]

    pruneMissingToolCallReferences(messages, [bad.call_id])

    expect(convertChatCompletionsMessagesToResponsesInput(messages)).toEqual([
      reasoning, good, { type: 'function_call_output', call_id: good.call_id, output: 'ok' },
    ])
  })
})
