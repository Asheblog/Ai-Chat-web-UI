/**
 * 编排终态集成测试：createAgentWebSearchResponse 与编排结果的接线。
 *
 * 编排层（runToolOrchestration）在单测里已覆盖，这里只把它替换成真实的终态对象，
 * 验证答复层如何落 SSE、追踪事件与终态状态：不得把上游未交付标成取消或成功。
 */
jest.mock('../../../db', () => ({
  prisma: {
    message: {
      update: jest.fn(async () => ({})),
      count: jest.fn(async () => 1),
    },
    chatSession: {
      count: jest.fn(async () => 1),
    },
  },
}))

jest.mock('../assistant-message-service', () => ({
  persistAssistantFinalResponse: jest.fn(async () => 7),
  upsertAssistantMessageByClientId: jest.fn(async () => null),
}))

jest.mock('../../../utils/model-capabilities', () => ({
  resolveModelCapabilitiesForSession: jest.fn(async () => ({})),
}))

// 工具处理器不属于本测试范围（且由检索侧并行改动）：只保留答复层需要的导出
jest.mock('../tool-handlers', () => ({
  sendUnsupportedToolError: jest.fn(),
}))

jest.mock('../../skills/skill-registry', () => ({
  createSkillRegistry: jest.fn(async () => ({
    getToolDefinitions: () => [
      {
        type: 'function',
        function: { name: 'python_runner', description: 'run', parameters: { type: 'object', properties: {} } },
      },
      {
        type: 'function',
        function: { name: 'web_search', description: 'search', parameters: { type: 'object', properties: {} } },
      },
    ],
    getAllowedToolNames: () => new Set<string>(['python_runner', 'web_search', 'read_url']),
    // 由各用例通过 globalThis.__webSearchToolResult 或 __webSearchToolHandler 按工具名注入结果
    handleToolCall: jest.fn(async (toolName: string, toolCall: any, args: any, context: any) => {
      const handler = (globalThis as any).__webSearchToolHandler
      if (typeof handler === 'function') {
        return handler(toolName, toolCall, args, context)
      }
      const results = (globalThis as any).__webSearchToolResult
      return results && results[toolName] ? results[toolName] : null
    }),
  })),
}))

jest.mock('../../../agent-runtime/tool-orchestrator', () => ({
  runToolOrchestration: jest.fn(),
}))

import { runToolOrchestration } from '../../../agent-runtime/tool-orchestrator'
import { persistAssistantFinalResponse } from '../assistant-message-service'
import { createSkillRegistry } from '../../skills/skill-registry'
import { streamMetaStore } from '../../../services/chat/stream-meta-store'
import { createAgentWebSearchResponse } from '../agent-web-search-response'
import { respondResearchPlanApproval } from '../research-plan-approval'
import { proxyChatStreamToExecution } from '../../execution/chat-stream-proxy'
import type { ExecutionSseEvent } from '@aichat/shared/execution-contract'

const runOrchestration = runToolOrchestration as jest.MockedFunction<typeof runToolOrchestration>

type TraceEvent = { event: string; payload: Record<string, unknown> }

const createTraceRecorder = () => {
  const events: TraceEvent[] = []
  return {
    events,
    recorder: {
      log: jest.fn((event: string, payload?: Record<string, unknown>) => {
        events.push({ event, payload: payload ?? {} })
      }),
      finalize: jest.fn(async () => {}),
      setMessageContext: jest.fn(),
    },
  }
}

const baseParams = (sessionId: number, traceRecorder: any) => ({
  session: {
    id: sessionId,
    connectionId: 10,
    modelRawId: 'gpt-4o-mini',
    connection: { id: 10, provider: 'openai' },
  } as any,
  sessionId,
  requestData: {},
  messagesPayload: [{ role: 'user', content: '帮我查一下最近的新闻' }],
  promptTokens: 100,
  contextLimit: 8000,
  contextRemaining: 7900,
  quotaSnapshot: null,
  userMessageRecord: { id: 5 },
  sseHeaders: { 'Content-Type': 'text/event-stream' },
  agentConfig: { engines: [] } as any,
  pythonToolConfig: {} as any,
  urlReaderConfig: { enableDeepseekFallback: false } as any,
  workspaceToolConfig: {} as any,
  agentMaxToolIterations: 4,
  toolFlags: { webSearch: true },
  requestedSkills: { builtin: ['web_search'], custom: [] } as any,
  provider: 'openai',
  baseUrl: 'https://api.example.com/v1',
  authHeader: {},
  extraHeaders: {},
  reasoningEnabled: false,
  reasoningSaveToDb: false,
  actorIdentifier: `actor-${sessionId}`,
  requestSignal: new AbortController().signal,
  assistantMessageId: null,
  assistantClientMessageId: null,
  streamProgressPersistIntervalMs: 50,
  traceRecorder,
  idleTimeoutMs: 0,
  maxConcurrentStreams: 8,
  concurrencyErrorMessage: 'too many streams',
})

const readSseEvents = async (response: Response): Promise<Array<Record<string, any>>> => {
  const text = await response.text()
  return text
    .split('\n\n')
    .map((chunk) => chunk.trim())
    .filter((chunk) => chunk.startsWith('data:'))
    .map((chunk) => chunk.replace(/^data:\s*/, ''))
    .filter((payload) => payload !== '[DONE]')
    .map((payload) => JSON.parse(payload))
}

const answerOutcome = (overrides: Record<string, unknown> = {}) => ({
  delivered: false,
  truncated: false,
  reason: 'provider_content_filter',
  source: 'provider_signal',
  suspectedInterception: false,
  matchedHintId: null,
  contentLength: 15,
  signal: { finishReason: 'content_filter' },
  ...overrides,
})

afterEach(() => {
  jest.clearAllMocks()
  delete (globalThis as any).__webSearchToolResult
  delete (globalThis as any).__webSearchToolHandler
})

describe('agent web search answer delivery terminal', () => {
  it('keeps a provider-blocked turn out of delivery without marking the run cancelled', async () => {
    const { events, recorder } = createTraceRecorder()
    const hint = '抱歉，我不能协助完成这个请求。'
    runOrchestration.mockImplementation(async (params) => {
      await params.onFirstResponseEvent?.()
      await params.onContentDelta?.(hint)
      await params.onUsage?.(
        { prompt_tokens: 120, completion_tokens: 8 },
        { iteration: 0, attempt: 1, toolsEnabled: true },
      )
      return {
        status: 'answer_not_delivered',
        content: hint,
        answerOutcome: answerOutcome({ contentLength: hint.length }) as any,
        usage: { prompt_tokens: 120, completion_tokens: 8 },
        messages: [],
        reasoningChunks: [],
        toolSchema: 'tools',
        stopReason: null,
        finalAnswerGenerated: false,
      } as any
    })

    const response = await createAgentWebSearchResponse(baseParams(101, recorder) as any)
    const sse = await readSseEvents(response)
    const complete = sse.find((event) => event.type === 'complete')!

    expect(complete.content).toBe(hint)
    expect(complete.finalAnswerGenerated).toBe(false)
    expect(complete.stopReason).toBeUndefined()
    expect(sse.some((event) => event.type === 'error')).toBe(false)

    const outcomeEvent = events.find((event) => event.event === 'agent:answer_outcome')!
    expect(outcomeEvent.payload).toMatchObject({
      delivered: false,
      reason: 'provider_content_filter',
      source: 'provider_signal',
      stopReason: null,
      contentLength: hint.length,
    })
    expect(JSON.stringify(outcomeEvent.payload).includes(hint)).toBe(false)

    const usageEvent = events.find((event) => event.event === 'agent:provider_usage')!
    expect(usageEvent.payload).toMatchObject({
      iteration: 0,
      attempt: 1,
      toolsEnabled: true,
      prompt: 120,
      completion: 8,
      total: 128,
    })

    const firstContentEvent = events.find((event) => event.event === 'agent:first_visible_content')!
    expect(typeof firstContentEvent.payload.elapsedMs).toBe('number')
    expect(firstContentEvent.payload).toMatchObject({ length: hint.length, iteration: 0 })
    expect(JSON.stringify(firstContentEvent.payload).includes(hint)).toBe(false)

    expect(recorder.finalize).toHaveBeenCalledWith('completed', expect.anything())
  })

  it('counts one usage snapshot per round and keeps round totals separate from the billed last round', async () => {
    const { recorder } = createTraceRecorder()
    runOrchestration.mockImplementation(async (params) => {
      // 同一轮的两份快照：后一份才完整，不得相加
      await params.onUsage?.(
        { prompt_tokens: 100, completion_tokens: 4 },
        { iteration: 0, attempt: 1, toolsEnabled: true },
      )
      await params.onUsage?.(
        { prompt_tokens: 130, completion_tokens: 9 },
        { iteration: 0, attempt: 1, toolsEnabled: true },
      )
      await params.onUsage?.(
        { prompt_tokens: 200, completion_tokens: 20 },
        { iteration: 1, attempt: 1, toolsEnabled: false },
      )
      return {
        status: 'completed',
        content: '2026 年 3 月 5 日，某媒体发布财报。',
        answerOutcome: answerOutcome({
          delivered: true,
          reason: null,
          source: 'none',
          contentLength: 22,
          signal: { finishReason: 'stop' },
        }) as any,
        usage: { prompt_tokens: 200, completion_tokens: 20 },
        messages: [],
        reasoningChunks: [],
        toolSchema: 'tools',
        stopReason: null,
        finalAnswerGenerated: true,
      } as any
    })

    const response = await createAgentWebSearchResponse(baseParams(102, recorder) as any)
    const sse = await readSseEvents(response)
    const complete = sse.find((event) => event.type === 'complete')!

    // 正常交付沿用既有 SSE：不带 finalAnswerGenerated=false，也不带 stopReason
    expect(complete.finalAnswerGenerated).not.toBe(false)
    expect(complete.stopReason).toBeUndefined()
    expect(complete.usage).toMatchObject({ prompt_tokens: 200, completion_tokens: 20 })

    const usageEvents = (recorder.log as jest.Mock).mock.calls
      .filter((call) => call[0] === 'agent:provider_usage')
      .map((call) => call[1])
    expect(usageEvents).toHaveLength(2)
    expect(usageEvents[0]).toMatchObject({ iteration: 0, attempt: 1, prompt: 130, completion: 9 })
    expect(usageEvents[1]).toMatchObject({ iteration: 1, attempt: 1, prompt: 200, completion: 20 })

    const finalizeMetadata = (recorder.finalize as jest.Mock).mock.calls[0][1].metadata
    expect(finalizeMetadata.providerUsageRounds).toBe(2)
    expect(finalizeMetadata.providerUsageTotals).toMatchObject({ prompt: 330, completion: 29 })

    const outcomeEvent = (recorder.log as jest.Mock).mock.calls.find(
      (call) => call[0] === 'agent:answer_outcome',
    )
    expect(outcomeEvent[1]).toMatchObject({ delivered: true, finalAnswerGenerated: true })
  })

  it('keeps cached_tokens aligned with cumulative cache hit tokens across tool rounds', async () => {
    const { recorder } = createTraceRecorder()
    const firstUsage = {
      prompt_tokens: 1000,
      completion_tokens: 10,
      total_tokens: 1010,
      prompt_tokens_details: { cached_tokens: 800 },
    }
    const finalUsage = {
      prompt_tokens: 1200,
      completion_tokens: 12,
      total_tokens: 1212,
      prompt_tokens_details: { cached_tokens: 900 },
    }
    runOrchestration.mockImplementation(async (params) => {
      await params.onUsage?.(firstUsage, { iteration: 0, attempt: 1, toolsEnabled: true })
      await params.onUsage?.(finalUsage, { iteration: 1, attempt: 1, toolsEnabled: false })
      return {
        status: 'completed',
        content: '最终回答',
        answerOutcome: answerOutcome({
          delivered: true,
          reason: null,
          source: 'none',
          contentLength: 4,
          signal: { finishReason: 'stop' },
        }) as any,
        usage: finalUsage,
        messages: [],
        reasoningChunks: [],
        toolSchema: 'tools',
        stopReason: null,
        finalAnswerGenerated: true,
      } as any
    })

    const response = await createAgentWebSearchResponse(baseParams(103, recorder) as any)
    const sse = await readSseEvents(response)
    const complete = sse.find((event) => event.type === 'complete')!

    expect(complete.usage).toMatchObject({
      prompt_tokens: 1200,
      prompt_cache_hit_tokens: 1700,
      prompt_cache_miss_tokens: 500,
      cached_tokens: 1700,
    })

    const persisted = (persistAssistantFinalResponse as jest.Mock).mock.calls[0][0]
    expect(persisted.usage).toMatchObject({
      promptCacheHitTokens: 1700,
      promptCacheMissTokens: 500,
    })
  })

  it('keeps the original non-delivered text visible when the provider streams no deltas', async () => {
    const { events, recorder } = createTraceRecorder()
    const hint = '作为AI语言模型，我无法访问互联网。'
    runOrchestration.mockImplementation(async () => ({
      status: 'answer_not_delivered',
      content: hint,
      answerOutcome: answerOutcome({
        reason: 'fixed_hint_phrase',
        source: 'content_hint',
        suspectedInterception: true,
        matchedHintId: 'zh-ai-cannot-browse',
        contentLength: hint.length,
        signal: {},
      }) as any,
      usage: null,
      messages: [],
      reasoningChunks: [],
      toolSchema: 'tools',
      stopReason: null,
      finalAnswerGenerated: false,
    }) as any)

    const response = await createAgentWebSearchResponse(baseParams(104, recorder) as any)
    const sse = await readSseEvents(response)
    const contentEvents = sse.filter((event) => event.type === 'content')
    const complete = sse.find((event) => event.type === 'complete')!

    expect(contentEvents.map((event) => event.content).join('')).toBe(hint)
    expect(complete.content).toBe(hint)
    expect(complete.finalAnswerGenerated).toBe(false)

    const outcomeEvent = events.find((event) => event.event === 'agent:answer_outcome')!
    expect(outcomeEvent.payload).toMatchObject({
      delivered: false,
      reason: 'fixed_hint_phrase',
      suspectedInterception: true,
      matchedHintId: 'zh-ai-cannot-browse',
    })
    // 固定话术只归类，不自动换模型、不重试
    expect(runOrchestration).toHaveBeenCalledTimes(1)
  })

  it('ends the retrieval chain from the machine-readable outcome without a second provider request', async () => {
    const { events, recorder } = createTraceRecorder()
    ;(globalThis as any).__webSearchToolResult = {
      web_search: {
        toolCallId: 'call_1',
        toolName: 'web_search',
        message: {
          role: 'tool',
          tool_call_id: 'call_1',
          name: 'web_search',
          content: JSON.stringify({
            retrievalOutcome: { status: 'failed', reason: 'all_sources_cooling_down' },
          }),
        },
      },
    }
    let chainEnd: unknown = 'not-called'
    runOrchestration.mockImplementation(async (params) => {
      await params.handleToolCall?.(
        'web_search',
        { id: 'call_1', function: { name: 'web_search', arguments: '{}' } } as any,
        {},
        0,
      )
      chainEnd = params.shouldEndToolChain?.({ toolNames: ['web_search'] }) ?? null
      // 编排对「来源提前用尽」不给 stopReason：无证据即未交付
      return {
        status: 'stopped_without_answer',
        content: '',
        usage: null,
        messages: [],
        reasoningChunks: [],
        toolSchema: 'tools',
        stopReason: null,
        finalAnswerGenerated: false,
        answerOutcome: null,
      } as any
    })

    const response = await createAgentWebSearchResponse(baseParams(105, recorder) as any)
    const sse = await readSseEvents(response)
    const complete = sse.find((event) => event.type === 'complete')!

    expect(chainEnd).toEqual({ cause: 'sources_cooling_down' })
    const chainEndEvent = events.find((event) => event.event === 'agent:retrieval_chain_ended')!
    expect(chainEndEvent.payload).toMatchObject({
      cause: 'sources_cooling_down',
      iteration: 0,
      retrievalRounds: 1,
      retrievalEvidenceRounds: 0,
    })
    expect(complete.finalAnswerGenerated).toBe(false)
    // 提前来源耗尽不冒充全局预算：SSE 不带 stopReason
    expect(complete.stopReason).toBeUndefined()
    expect(runOrchestration).toHaveBeenCalledTimes(1)
    expect(sse.some((event) => event.type === 'error')).toBe(false)
  })

  it('does not end the chain when the same round also ran read_url', async () => {
    const { events, recorder } = createTraceRecorder()
    const webSearchResult = {
      message: {
        role: 'tool',
        tool_call_id: 'call_search',
        name: 'web_search',
        content: JSON.stringify({
          retrievalOutcome: { status: 'failed', reason: 'all_sources_cooling_down' },
        }),
      },
    }
    const readUrlResult = {
      message: {
        role: 'tool',
        tool_call_id: 'call_read',
        name: 'read_url',
        content: '网页正文：该公司发布了 2026 年第一季度财报。',
      },
    }
    ;(globalThis as any).__webSearchToolResult = {
      web_search: webSearchResult,
      read_url: readUrlResult,
    }
    let chainEnd: unknown = 'not-called'
    runOrchestration.mockImplementation(async (params) => {
      await params.handleToolCall?.(
        'web_search',
        { id: 'call_search', function: { name: 'web_search', arguments: '{}' } } as any,
        {},
        0,
      )
      await params.handleToolCall?.(
        'read_url',
        { id: 'call_read', function: { name: 'read_url', arguments: '{}' } } as any,
        {},
        0,
      )
      chainEnd = params.shouldEndToolChain?.({ toolNames: ['web_search', 'read_url'] }) ?? null
      return {
        status: 'completed',
        content: '基于 read_url 正文的回答',
        answerOutcome: answerOutcome({
          delivered: true,
          reason: null,
          source: 'none',
          contentLength: 15,
          signal: { finishReason: 'stop' },
        }) as any,
        usage: null,
        messages: [],
        reasoningChunks: [],
        toolSchema: 'tools',
        stopReason: null,
        finalAnswerGenerated: true,
      } as any
    })

    const response = await createAgentWebSearchResponse(baseParams(106, recorder) as any)
    const sse = await readSseEvents(response)
    const complete = sse.find((event) => event.type === 'complete')!

    expect(chainEnd).toBeNull()
    expect(events.some((event) => event.event === 'agent:retrieval_chain_ended')).toBe(false)
    expect(complete.content).toBe('基于 read_url 正文的回答')
  })

  it('does not count a failed read_url as retained evidence', async () => {
    const { recorder } = createTraceRecorder()
    ;(globalThis as any).__webSearchToolResult = {
      read_url: {
        message: {
          role: 'tool',
          tool_call_id: 'call_read',
          name: 'read_url',
          content: JSON.stringify({
            url: 'https://example.com/a',
            retrievalOutcome: { status: 'failed', reason: 'read_failed' },
            evidenceSummary: { source: 'origin', results: 0, read: 0, readFailed: 1 },
          }),
        },
      },
    }
    let retained: unknown = 'not-called'
    runOrchestration.mockImplementation(async (params) => {
      await params.handleToolCall?.(
        'read_url',
        { id: 'call_read', function: { name: 'read_url', arguments: '{}' } } as any,
        {},
        0,
      )
      retained = params.hasRetainedEvidence?.()
      return {
        status: 'stopped_without_answer',
        content: '',
        usage: null,
        messages: [],
        reasoningChunks: [],
        toolSchema: 'tools',
        stopReason: null,
        finalAnswerGenerated: false,
        answerOutcome: null,
      } as any
    })

    const response = await createAgentWebSearchResponse(baseParams(107, recorder) as any)
    // 必须先消费流再断言：编排在 ReadableStream.start() 里执行
    await readSseEvents(response)
    expect(runOrchestration).toHaveBeenCalledTimes(1)
    expect(retained).toBe(false)
  })

  it('counts a successful read_url body as retained evidence', async () => {
    const { recorder } = createTraceRecorder()
    const summary = JSON.stringify({
      source: 'origin',
      queries: [],
      results: 1,
      read: 1,
      readFailed: 0,
    })
    ;(globalThis as any).__webSearchToolResult = {
      read_url: {
        message: {
          role: 'tool',
          tool_call_id: 'call_read',
          name: 'read_url',
          content: `正文：该公司发布了财报。\n\n## 检索摘要\n${summary}`,
        },
      },
    }
    let retained: unknown = 'not-called'
    runOrchestration.mockImplementation(async (params) => {
      await params.handleToolCall?.(
        'read_url',
        { id: 'call_read', function: { name: 'read_url', arguments: '{}' } } as any,
        {},
        0,
      )
      retained = params.hasRetainedEvidence?.()
      return {
        status: 'stopped_without_answer',
        content: '',
        usage: null,
        messages: [],
        reasoningChunks: [],
        toolSchema: 'tools',
        stopReason: null,
        finalAnswerGenerated: false,
        answerOutcome: null,
      } as any
    })

    const response = await createAgentWebSearchResponse(baseParams(108, recorder) as any)
    // 必须先消费流再断言：编排在 ReadableStream.start() 里执行
    await readSseEvents(response)
    expect(runOrchestration).toHaveBeenCalledTimes(1)
    expect(retained).toBe(true)
  })

  it('reports cancellation without emitting a provider error or an answer outcome', async () => {
    const { events, recorder } = createTraceRecorder()
    runOrchestration.mockImplementation(async () => {
      // 客户端取消：先置取消标记，再让编排按取消抛错
      streamMetaStore.cancelAllStreamsForSession(103)
      throw new Error('Agent stream cancelled by client')
    })

    const response = await createAgentWebSearchResponse(baseParams(103, recorder) as any)
    const sse = await readSseEvents(proxyChatStreamToExecution({ legacyResponse: response, sessionId: 103, runKey: 'cancel-103' }))

    expect(sse.find((event) => event.type === 'run_complete')).toMatchObject({ status: 'cancelled' })
    expect(sse.some((event) => event.type === 'run_error')).toBe(false)
    expect(events.some((event) => event.event === 'stream:cancelled')).toBe(true)
    expect(events.some((event) => event.event === 'agent:answer_outcome')).toBe(false)
    expect(recorder.finalize).toHaveBeenCalledWith('cancelled', expect.anything())
  })

  it('releases the run and heartbeats when tool registration fails', async () => {
    jest.useFakeTimers()
    const sessionId = 114
    const clientMessageId = 'failed-tool-registration'
    const { recorder } = createTraceRecorder()
    jest.mocked(createSkillRegistry).mockRejectedValueOnce(new Error('skill catalog unavailable'))
    try {
      const response = await createAgentWebSearchResponse({
        ...baseParams(sessionId, recorder), clientMessageId, heartbeatIntervalMs: 1000,
      } as any)
      await response.text().catch(() => undefined)
      expect(streamMetaStore.findStreamMetaByClientMessageId(sessionId, clientMessageId)).toBeNull()
      expect(recorder.finalize).toHaveBeenCalledWith('error', expect.anything())
      expect(jest.getTimerCount()).toBe(0)
    } finally {
      streamMetaStore.cancelAllStreamsForSession(sessionId)
      jest.useRealTimers()
    }
  })

  it('closes the stream and releases the active run when the no-search choice is cancelled', async () => {
    const sessionId = 113
    const clientMessageId = 'cancel-no-search-choice'
    const { recorder } = createTraceRecorder()
    const terminationRecorded = new Promise<void>((resolve) => {
      recorder.log.mockImplementation((event) => {
        if (event === 'deep_research:plan_terminated') resolve()
      })
    })
    const response = await createAgentWebSearchResponse({
      ...baseParams(sessionId, recorder),
      clientMessageId,
      toolFlags: { webSearch: false, deepResearch: true },
      heartbeatIntervalMs: 0,
    } as any)
    const reader = response.body!.getReader()
    try {
      const readPayload = async () => {
        const { value, done } = await reader.read()
        return done ? null : JSON.parse(new TextDecoder().decode(value).slice('data: '.length))
      }
      let pending = await readPayload()
      while (pending && pending.phase !== 'pending_approval') pending = await readPayload()
      expect(pending).not.toBeNull()
      respondResearchPlanApproval({
        sessionId,
        actorIdentifier: `actor-${sessionId}`,
        toolCallId: pending.id,
        decision: 'cancel',
      })
      await terminationRecorded
      expect(await readPayload()).toMatchObject({ phase: 'rejected' })
      expect(await readPayload()).toMatchObject({ type: 'complete', streamStatus: 'cancelled' })
      await expect(reader.read()).resolves.toMatchObject({ done: true })
      expect(streamMetaStore.findStreamMetaByClientMessageId(sessionId, clientMessageId)).toBeNull()
      expect(recorder.finalize).toHaveBeenCalledWith('cancelled', expect.anything())
    } finally {
      await reader.cancel()
      streamMetaStore.cancelAllStreamsForSession(sessionId)
    }
  })

  it('keeps tool requestSignal un-aborted on HTTP disconnect, completes, persists final answer, and logs stream:downstream_closed', async () => {
    const { events, recorder } = createTraceRecorder()
    const httpController = new AbortController()
    let observedToolSignal: AbortSignal | undefined
    let abortedDuringTool = false

    ;(globalThis as any).__webSearchToolHandler = async (
      _toolName: string,
      toolCall: any,
      _args: any,
      context: any,
    ) => {
      observedToolSignal = context.requestSignal
      // Simulate downstream HTTP SSE disconnect mid-tool execution
      httpController.abort()
      await Promise.resolve()
      abortedDuringTool = Boolean(context.requestSignal?.aborted)
      return {
        toolCallId: toolCall?.id ?? 'call_py',
        toolName: 'python_runner',
        message: {
          role: 'tool',
          tool_call_id: toolCall?.id ?? 'call_py',
          name: 'python_runner',
          content: '{"stdout":"42"}',
        },
      }
    }

    runOrchestration.mockImplementation(async (params) => {
      // Simulate pre-tool disconnect check as well: signal still stays decoupled
      await params.handleToolCall?.(
        'python_runner',
        { id: 'call_py', function: { name: 'python_runner', arguments: '{}' } } as any,
        {},
        0,
      )
      return {
        status: 'completed',
        content: '最终计算结果是 42。',
        answerOutcome: answerOutcome({
          delivered: true,
          reason: null,
          source: 'none',
          contentLength: 11,
          signal: { finishReason: 'stop' },
        }) as any,
        usage: { prompt_tokens: 50, completion_tokens: 10 },
        messages: [],
        reasoningChunks: [],
        toolSchema: 'tools',
        stopReason: null,
        finalAnswerGenerated: true,
      } as any
    })

    const response = await createAgentWebSearchResponse({
      ...baseParams(109, recorder),
      requestSignal: httpController.signal,
    } as any)
    const executionEvents: ExecutionSseEvent[] = []
    const bridged = proxyChatStreamToExecution({
      legacyResponse: response,
      sessionId: 109,
      runKey: 'run-http-disconnect',
      onEvent: (event) => { executionEvents.push(event) },
    })
    await bridged.text()

    expect(executionEvents).toContainEqual(expect.objectContaining({
      type: 'run_complete',
      payload: expect.objectContaining({ output: { content: '最终计算结果是 42。' } }),
    }))
    expect(observedToolSignal).toBeDefined()
    expect(abortedDuringTool).toBe(false)
    expect(observedToolSignal?.aborted).toBe(false)
    expect(persistAssistantFinalResponse).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 109,
        content: '最终计算结果是 42。',
      }),
    )
    const closedEvent = events.find((event) => event.event === 'stream:downstream_closed')
    expect(closedEvent).toBeDefined()
    expect(closedEvent?.payload).toMatchObject({
      sessionId: 109,
      reason: 'request-signal-abort',
      inToolExecution: true,
    })
    expect(recorder.finalize).toHaveBeenCalledWith('completed', expect.anything())
  })

  it('aborts tool context requestSignal on explicit cancelStreamMeta or pendingCancelMarker', async () => {
    const { events, recorder } = createTraceRecorder()
    let observedToolSignal: AbortSignal | undefined
    let abortedAfterCancel = false

    ;(globalThis as any).__webSearchToolHandler = async (
      _toolName: string,
      toolCall: any,
      _args: any,
      context: any,
    ) => {
      observedToolSignal = context.requestSignal
      const meta = streamMetaStore.findStreamMetaByClientMessageId(110, 'client-cancel-tool')
      streamMetaStore.cancelStreamMeta(meta)
      abortedAfterCancel = Boolean(context.requestSignal?.aborted)
      return {
        toolCallId: toolCall?.id ?? 'call_py_cancel',
        toolName: 'python_runner',
        message: {
          role: 'tool',
          tool_call_id: toolCall?.id ?? 'call_py_cancel',
          name: 'python_runner',
          content: '{"error":"cancelled"}',
        },
      }
    }

    runOrchestration.mockImplementation(async (params) => {
      await params.handleToolCall?.(
        'python_runner',
        { id: 'call_py_cancel', function: { name: 'python_runner', arguments: '{}' } } as any,
        {},
        0,
      )
      params.checkAbort?.()
      return { status: 'completed', content: 'unreachable' } as any
    })

    const response = await createAgentWebSearchResponse({
      ...baseParams(110, recorder),
      clientMessageId: 'client-cancel-tool',
    } as any)
    await readSseEvents(response)

    expect(observedToolSignal).toBeDefined()
    expect(abortedAfterCancel).toBe(true)
    expect(observedToolSignal?.aborted).toBe(true)
    expect(events.some((event) => event.event === 'stream:cancelled')).toBe(true)
    expect(recorder.finalize).toHaveBeenCalledWith('cancelled', expect.anything())

    // Also verify pendingCancelMarker triggers cancelStreamMeta -> aborts runSignal
    const { events: markerEvents, recorder: markerRecorder } = createTraceRecorder()
    let markerToolSignal: AbortSignal | undefined
    ;(globalThis as any).__webSearchToolHandler = async (
      _toolName: string,
      toolCall: any,
      _args: any,
      context: any,
    ) => {
      markerToolSignal = context.requestSignal
      return {
        toolCallId: toolCall?.id ?? 'call_marker',
        toolName: 'python_runner',
        message: { role: 'tool', tool_call_id: toolCall?.id ?? 'call_marker', name: 'python_runner', content: '{}' },
      }
    }
    runOrchestration.mockImplementation(async (params) => {
      await params.handleToolCall?.(
        'python_runner',
        { id: 'call_marker', function: { name: 'python_runner', arguments: '{}' } } as any,
        {},
        0,
      )
      streamMetaStore.registerPendingCancelMarker({ sessionId: 111, clientMessageId: 'client-marker-tool' })
      params.checkAbort?.()
      return { status: 'completed', content: 'unreachable' } as any
    })
    const markerResp = await createAgentWebSearchResponse({
      ...baseParams(111, markerRecorder),
      clientMessageId: 'client-marker-tool',
    } as any)
    await readSseEvents(markerResp)
    expect(markerToolSignal?.aborted).toBe(true)
    expect(markerEvents.some((event) => event.event === 'stream:cancelled')).toBe(true)
  })

  it('writes SSE heartbeat comments (: ping) during idle agent execution', async () => {
    const { recorder } = createTraceRecorder()
    jest.useFakeTimers()
    try {
      let releaseOrchestration!: () => void
      const orchestrationGate = new Promise<void>((resolve) => {
        releaseOrchestration = resolve
      })
      runOrchestration.mockImplementation(async () => {
        await orchestrationGate
        return {
          status: 'completed',
          content: 'done after idle',
          answerOutcome: answerOutcome({
            delivered: true,
            reason: null,
            source: 'none',
            contentLength: 15,
            signal: { finishReason: 'stop' },
          }) as any,
          usage: null,
          messages: [],
          reasoningChunks: [],
          toolSchema: 'tools',
          stopReason: null,
          finalAnswerGenerated: true,
        } as any
      })

      const response = await createAgentWebSearchResponse({
        ...baseParams(112, recorder),
        heartbeatIntervalMs: 1000,
      } as any)
      const textPromise = response.text()
      await jest.advanceTimersByTimeAsync(1100)
      releaseOrchestration()
      const body = await textPromise

      expect(body).toContain(': ping\n\n')
    } finally {
      jest.useRealTimers()
    }
  })
})
