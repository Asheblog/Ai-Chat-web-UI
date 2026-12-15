import { guardToolLoopMessages } from '../tool-loop-context-guard'

describe('tool-loop-context-guard', () => {
  it('keeps messages untouched when total tokens are within limit', async () => {
    const messages = [
      { role: 'system', content: '系统提示' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好，我在。' },
    ]

    const result = await guardToolLoopMessages({
      messages,
      contextLimit: 8000,
      mode: 'normal',
    })

    expect(result.changed).toBe(false)
    expect(result.messages).toEqual(messages)
  })

  it('compresses oversized old tool messages and preserves latest user input', async () => {
    const heavySummary = Array.from({ length: 2200 }, (_, idx) => `token_${idx}`).join(' ')
    const longToolPayload = JSON.stringify({
      summary: heavySummary,
      taskResults: Array.from({ length: 20 }).map((_, idx) => ({
        id: idx + 1,
        text: `snippet_${idx}_${Array.from({ length: 40 }, (_v, n) => `w${n}`).join(' ')}`,
      })),
    })

    const messages = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '先帮我联网查资料' },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{}' } }],
      },
      {
        role: 'tool',
        name: 'web_search',
        tool_call_id: 'call_1',
        content: longToolPayload,
      },
      { role: 'user', content: '继续总结并回答重点' },
    ]

    const result = await guardToolLoopMessages({
      messages,
      contextLimit: 320,
      mode: 'normal',
    })

    expect(result.changed).toBe(true)
    expect(result.afterTokens).toBeLessThan(result.beforeTokens)
    expect(result.messages[result.messages.length - 1]).toMatchObject({
      role: 'user',
      content: '继续总结并回答重点',
    })

    const compressedToolMessage = result.messages.find((item) => item.role === 'tool')
    expect(typeof compressedToolMessage?.content).toBe('string')
    expect(String(compressedToolMessage?.content)).toContain('工具结果')
    expect(String(compressedToolMessage?.content).length).toBeLessThan(longToolPayload.length)
  })

  it('aggressive mode can further reduce context compared with normal mode', async () => {
    const hugeTool = Array.from({ length: 3200 }, (_, idx) => `result_piece_${idx}`).join(' ')
    const messages = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '问题 A' },
      { role: 'assistant', content: '', tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'web_search', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_1', name: 'web_search', content: hugeTool },
      { role: 'assistant', content: '收到' },
      { role: 'user', content: '请继续' },
    ]

    const normal = await guardToolLoopMessages({
      messages,
      contextLimit: 320,
      mode: 'normal',
    })
    const aggressive = await guardToolLoopMessages({
      messages,
      contextLimit: 320,
      mode: 'aggressive',
    })

    expect(aggressive.afterTokens).toBeLessThanOrEqual(normal.afterTokens)
  })

  it('never overwrites protected tail messages or strips their reasoning_content when older messages can be trimmed', async () => {
    const oldHugeTool = Array.from({ length: 1200 }, (_, idx) => `old_chunk_${idx}`).join(' ')
    const tailTool = Array.from({ length: 220 }, (_, idx) => `recent_chunk_${idx}`).join(' ')
    const messages = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '首轮问题' },
      {
        role: 'assistant',
        content: '早期思考前输出',
        reasoning_content: 'old reasoning to fold',
        tool_calls: [{ id: 'call_old', type: 'function', function: { name: 'web_search', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_old', name: 'web_search', content: oldHugeTool },
      // 末尾 6 条（normal tailProtect = 6）应受保护
      { role: 'user', content: '第二轮追问' },
      {
        role: 'assistant',
        content: '正在检索最新进展',
        reasoning_content: 'protected tail reasoning 1',
        tool_calls: [{ id: 'call_tail_1', type: 'function', function: { name: 'read_url', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_tail_1', name: 'read_url', content: tailTool },
      {
        role: 'assistant',
        content: '继续分析',
        reasoning_content: 'protected tail reasoning 2',
        tool_calls: [{ id: 'call_tail_2', type: 'function', function: { name: 'read_url', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_tail_2', name: 'read_url', content: 'short recent result' },
      { role: 'user', content: '请给出最终总结' },
    ]

    const result = await guardToolLoopMessages({
      messages,
      contextLimit: 2400,
      mode: 'normal',
    })

    expect(result.changed).toBe(true)
    const oldTool = result.messages.find((m) => m.tool_call_id === 'call_old')
    expect(String(oldTool?.content)).toContain('工具结果已压缩')

    const tailAssistant1 = result.messages.find(
      (m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_tail_1',
    )
    const tailAssistant2 = result.messages.find(
      (m) => m.role === 'assistant' && m.tool_calls?.[0]?.id === 'call_tail_2',
    )
    const tailTool1 = result.messages.find((m) => m.tool_call_id === 'call_tail_1')
    expect(tailAssistant1?.content).toBe('正在检索最新进展')
    expect(tailAssistant1?.reasoning_content).toBe('protected tail reasoning 1')
    expect(tailAssistant2?.content).toBe('继续分析')
    expect(tailAssistant2?.reasoning_content).toBe('protected tail reasoning 2')
    expect(tailTool1?.content).toBe(tailTool)
  })

  it('folds non-protected assistant reasoning before ever touching protected tail reasoning_content', async () => {
    const oldReasoning = Array.from({ length: 100 }, (_, i) => `step_${i}`).join(' ')
    const oldAssistantText = Array.from({ length: 800 }, (_, i) => `word_${i}`).join(' ')
    const messages = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '首轮问题' },
      {
        role: 'assistant',
        content: oldAssistantText,
        reasoning_content: oldReasoning,
        tool_calls: [{ id: 'call_old', type: 'function', function: { name: 'web_search', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_old', name: 'web_search', content: 'ok' },
      // 末尾 6 条受保护
      { role: 'user', content: '第二轮' },
      {
        role: 'assistant',
        content: '尾部思考前输出',
        reasoning_content: 'tail reasoning intact',
        tool_calls: [{ id: 'call_tail', type: 'function', function: { name: 'read_url', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_tail', name: 'read_url', content: 'short result' },
      { role: 'assistant', content: '中间回复' },
      { role: 'user', content: '第三轮' },
      { role: 'assistant', content: '准备总结' },
    ]

    const result = await guardToolLoopMessages({
      messages,
      contextLimit: 1000,
      mode: 'normal',
    })

    expect(result.changed).toBe(true)
    const oldAssistant = result.messages.find((m) => m.tool_calls?.[0]?.id === 'call_old')
    expect(oldAssistant?.reasoning_content).toBeUndefined()
    const tailAssistant = result.messages.find((m) => m.tool_calls?.[0]?.id === 'call_tail')
    expect(tailAssistant?.content).toBe('尾部思考前输出')
    expect(tailAssistant?.reasoning_content).toBe('tail reasoning intact')
  })

  it('protects entire current user turn with many parallel tool calls and preserves reasoning_content', async () => {
    const hugeOldTool = Array.from({ length: 2000 }, (_, idx) => `old_${idx}`).join(' ')
    const toolCalls = Array.from({ length: 8 }, (_, idx) => ({
      id: `call_par_${idx}`,
      type: 'function',
      function: { name: 'web_search', arguments: '{}' },
    }))
    const toolResults = toolCalls.map((call, idx) => ({
      role: 'tool',
      tool_call_id: call.id,
      name: 'web_search',
      content: `result_${idx} ` + 'x'.repeat(120),
    }))
    const messages = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '首轮' },
      {
        role: 'assistant',
        content: 'old',
        reasoning_content: 'old reasoning',
        tool_calls: [{ id: 'call_old', type: 'function', function: { name: 'web_search', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_old', name: 'web_search', content: hugeOldTool },
      { role: 'user', content: '当前轮问题' },
      {
        role: 'assistant',
        content: '正在并行检索',
        reasoning_content: 'current turn parallel reasoning',
        responses_replay_items: [{ type: 'reasoning', id: 'rs_cur', encrypted_content: 'enc_cur' }],
        tool_calls: toolCalls,
      },
      ...toolResults,
    ]

    const result = await guardToolLoopMessages({
      messages,
      contextLimit: 900,
      mode: 'normal',
    })

    expect(result.changed).toBe(true)
    const currentAssistant = result.messages.find((m) => m.role === 'assistant' && m.tool_calls?.length === 8)
    expect(currentAssistant).toBeDefined()
    expect(currentAssistant?.reasoning_content).toBe('current turn parallel reasoning')
    expect(currentAssistant?.responses_replay_items).toEqual([
      { type: 'reasoning', id: 'rs_cur', encrypted_content: 'enc_cur' },
    ])
    for (const call of toolCalls) {
      expect(result.messages.some((m) => m.tool_call_id === call.id)).toBe(true)
    }
    // 旧轮次的超长 tool 结果可被压缩或整组移除，但不得留半截
    const hasOldAssistant = result.messages.some((m) => m.tool_calls?.some((c: any) => c.id === 'call_old'))
    const hasOldTool = result.messages.some((m) => m.tool_call_id === 'call_old')
    expect(hasOldAssistant).toBe(hasOldTool)
  })

  it('drops a legacy parallel functions group as a unit', async () => {
    const messages = [
      { role: 'assistant', content: 'word '.repeat(200), function_call: { name: 'first', arguments: '{}' } },
      { role: 'assistant', content: '', function_call: { name: 'second', arguments: '{}' } },
      { role: 'function', name: 'first', content: 'first result' },
      { role: 'function', name: 'second', content: 'second result' },
      { role: 'user', content: 'word '.repeat(217) },
      { role: 'assistant', content: 'ok' },
      { role: 'user', content: 'continue' },
    ]

    const result = await guardToolLoopMessages({ messages, contextLimit: 256, mode: 'aggressive' })

    expect(result.messages).toEqual(messages.slice(4))
  })

  it('can fit successive active tool rounds by dropping the oldest complete groups', async () => {
    const currentUser = { role: 'user', content: '比较搜索结果' }
    const rounds = Array.from({ length: 10 }, (_, i) => [
      {
        role: 'assistant',
        content: '',
        reasoning_content: 'round ' + i,
        tool_calls: [{ id: 'call_' + i, type: 'function', function: { name: 'web_search', arguments: '{}' } }],
      },
      { role: 'tool', tool_call_id: 'call_' + i, content: 'word '.repeat(45) },
    ])

    const result = await guardToolLoopMessages({
      messages: [currentUser, ...rounds.flat()], contextLimit: 256, mode: 'aggressive',
    })

    expect(result.afterTokens).toBeLessThanOrEqual(result.targetTokens)
    expect(result.messages[0]).toEqual(currentUser)
    expect(result.messages.slice(-4)).toEqual(rounds.slice(-2).flat())
    const retainedCalls = result.messages.flatMap((msg) => msg.tool_calls?.map((call: { id: string }) => call.id) ?? [])
    const retainedOutputs = result.messages.filter((msg) => msg.role === 'tool').map((msg) => msg.tool_call_id)
    expect(retainedOutputs).toEqual(retainedCalls)
  })

  it('drops older parallel tool-call groups atomically in Step 4', async () => {
    const toolCalls = Array.from({ length: 4 }, (_, idx) => ({
      id: `call_old_par_${idx}`,
      type: 'function',
      function: { name: 'web_search', arguments: '{}' },
    }))
    const messages = [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: '第一轮' },
      {
        role: 'assistant',
        content: '',
        tool_calls: toolCalls,
      },
      ...toolCalls.map((call, idx) => ({
        role: 'tool',
        tool_call_id: call.id,
        name: 'web_search',
        content: `r_${idx} ` + 'big '.repeat(200),
      })),
      { role: 'assistant', content: '旧回答' },
      { role: 'user', content: '第二轮' },
      { role: 'assistant', content: '当前轮回答' },
    ]

    const result = await guardToolLoopMessages({
      messages,
      contextLimit: 300,
      mode: 'aggressive',
    })

    expect(result.changed).toBe(true)
    // 任何 tool 结果不能在没有对应 assistant tool_calls 的情况下残留
    for (const msg of result.messages) {
      if (msg.role === 'tool') {
        throw new Error(`unexpected orphan tool message: ${JSON.stringify(msg)}`)
      }
      if (msg.role === 'assistant' && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
        for (const call of msg.tool_calls) {
          expect(result.messages.some((m) => m.tool_call_id === call.id)).toBe(true)
        }
      }
    }
  })
})
