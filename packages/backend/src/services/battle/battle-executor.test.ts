import { BattleExecutor } from './battle-executor'
import type { PreparedChatRequest } from '../../agent-runtime/chat-request-builder'

const buildPreparedRequest = (messages: any[]): PreparedChatRequest => ({
  promptTokens: 10,
  contextLimit: 120000,
  contextRemaining: 119000,
  appliedMaxTokens: 1000,
  contextEnabled: false,
  systemSettings: {},
  providerRequest: {
    providerLabel: 'openai',
    providerHost: null,
    baseUrl: 'https://example.com/v1',
    rawModelId: 'glm-5',
    url: 'https://example.com/v1/chat/completions',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
    authHeader: { Authorization: 'Bearer test' },
    extraHeaders: {},
    body: {
      model: 'glm-5',
      messages,
      stream: false,
      temperature: 0.7,
      max_tokens: 512,
    },
    timeoutMs: 30000,
  },
  messagesPayload: messages,
  baseRequestBody: {
    model: 'glm-5',
    messages,
    stream: false,
    temperature: 0.7,
    max_tokens: 512,
  },
  reasoning: {
    enabled: true,
    effort: 'high',
  },
})

const buildContext = () => ({
  checkRunCancelled: () => {},
  checkAttemptCancelled: () => {},
  buildAbortHandlers: () => ({}),
  buildTraceContext: (extra?: Record<string, unknown>) => extra || {},
})

describe('BattleExecutor', () => {
  it('sends text-only user content as plain string for provider compatibility', async () => {
    const messages = [
      { role: 'system', content: '今天日期是 2026-03-16' },
      {
        role: 'user',
        content: [{ type: 'text', text: '你好，求解这个题目' }],
      },
    ]

    const prepared = buildPreparedRequest(messages)
    const prepare = jest.fn(async () => prepared)
    const secretVault = {
      getSecretView: jest.fn(async () => ({
        scope: 'system', scopeId: 'system', kind: 'api_key',
        refType: 'web_search', refId: 'deepseek', hasValue: true,
      })),
      decryptById: jest.fn(async () => 'test-key'),
    }
    const requestWithBackoff = jest.fn(async () => {
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    })

    const executor = new BattleExecutor({
      requestBuilder: { prepare } as any,
      requester: { requestWithBackoff } as any,
      secretVault: secretVault as any,
    })

    await executor.executeModel({
      prompt: '你好，求解这个题目',
      promptImages: [],
      modelConfig: { modelId: 'glm-5', skills: { builtin: [] } },
      resolved: { connection: { id: 1 } as any, rawModelId: 'glm-5' },
      systemSettings: {},
      context: buildContext(),
    })

    const providerBody = requestWithBackoff.mock.calls[0][0].request.body
    expect(providerBody.messages[1].content).toBe('你好，求解这个题目')
  })

  it('extracts cache metrics from provider usage in executeModel', async () => {
    const messages = [{ role: 'user', content: 'hi' }]
    const prepared = buildPreparedRequest(messages)
    const executor = new BattleExecutor({
      requestBuilder: { prepare: jest.fn(async () => prepared) } as any,
      requester: {
        requestWithBackoff: jest.fn(async () =>
          new Response(
            JSON.stringify({
              choices: [{ message: { content: 'cached answer' } }],
              usage: {
                prompt_tokens: 150,
                completion_tokens: 30,
                total_tokens: 180,
                prompt_tokens_details: { cached_tokens: 100 },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          ),
        ),
      } as any,
    })

    const result = await executor.executeModel({
      prompt: 'hi',
      promptImages: [],
      modelConfig: { modelId: 'glm-5', skills: { builtin: [] } },
      resolved: { connection: { id: 1 } as any, rawModelId: 'glm-5' },
      systemSettings: {},
      context: buildContext(),
    })

    expect(result.usage).toMatchObject({
      prompt_tokens: 150,
      completion_tokens: 30,
      total_tokens: 180,
      prompt_cache_hit_tokens: 100,
      prompt_cache_miss_tokens: 50,
      cached_tokens: 100,
    })
  })

  it('enters tool orchestration for builtin web-search with DeepSeek and latest prompt image', async () => {
    const messages = [
      { role: 'system', content: 'assistant' },
      {
        role: 'user',
        content: [
          { type: 'text', text: '这是什么' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } },
        ],
      },
    ]
    const prepared = buildPreparedRequest(messages)
    prepared.providerRequest.rawModelId = 'deepseek-chat'
    const prepare = jest.fn(async () => prepared)
    const secretVault = {
      getSecretView: jest.fn(async () => ({
        scope: 'system', scopeId: 'system', kind: 'api_key',
        refType: 'web_search', refId: 'deepseek', hasValue: true,
      })),
      decryptById: jest.fn(async () => 'test-key'),
    }
    const requestWithBackoff = jest.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const executor = new BattleExecutor({
      requestBuilder: { prepare } as any,
      requester: { requestWithBackoff } as any,
      secretVault: secretVault as any,
    })

    await executor.executeModel({
      prompt: '这是什么',
      promptImages: [{ mime: 'image/png', data: 'aGVsbG8=' }],
      modelConfig: { modelId: 'deepseek-chat', skills: { builtin: ['web-search'] } },
      resolved: { connection: { id: 1 } as any, rawModelId: 'deepseek-chat' },
      systemSettings: {
        web_search_agent_enable: 'true',
        web_search_enabled_engines: 'deepseek',
        web_search_deepseek_secret_id: '7',
      },
      context: buildContext(),
    })

    const firstBody = requestWithBackoff.mock.calls[0][0].request.body
    expect(firstBody.messages).toEqual(expect.any(Array))
    expect(JSON.stringify(firstBody.messages)).toContain('data:image/png;base64,aGVsbG8=')
    expect(JSON.parse(JSON.stringify(firstBody)).tools?.map((t: any) => t.function?.name)).toEqual(
      expect.arrayContaining(['web_search', 'reverse_image_search']),
    )
  })

  it('enters tool orchestration for builtin url-reader without custom skills', async () => {
    const messages = [{ role: 'user', content: '读一下这个页面' }]
    const prepared = buildPreparedRequest(messages)
    const prepare = jest.fn(async () => prepared)
    const requestWithBackoff = jest.fn(async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'ok' } }],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      ),
    )
    const executor = new BattleExecutor({
      requestBuilder: { prepare } as any,
      requester: { requestWithBackoff } as any,
    })

    await executor.executeModel({
      prompt: '读一下这个页面',
      promptImages: [],
      modelConfig: { modelId: 'glm-5', skills: { builtin: ['url-reader'] } },
      resolved: { connection: { id: 1 } as any, rawModelId: 'glm-5' },
      systemSettings: {},
      context: buildContext(),
    })

    const firstBody = requestWithBackoff.mock.calls[0][0].request.body
    expect(JSON.parse(JSON.stringify(firstBody)).tools?.map((t: any) => t.function?.name)).toEqual(
      expect.arrayContaining(['read_url']),
    )
  })
})
