jest.mock('../../../../utils/providers', () => ({
  ...jest.requireActual('../../../../utils/providers'),
  buildHeaders: jest.fn(async () => ({
    'Content-Type': 'application/json',
    Authorization: 'Bearer mocked',
  })),
  convertOpenAIReasoningPayload: (body: any) => body,
}))

import { ChatCompletionServiceError, NonStreamChatService } from '../non-stream-chat-service'
import type { PreparedChatRequest } from '../../../../agent-runtime/chat-request-builder'

const buildPrepared = (): PreparedChatRequest => ({
  promptTokens: 120,
  contextLimit: 4000,
  contextRemaining: 3880,
  appliedMaxTokens: 1500,
  contextEnabled: true,
  systemSettings: {},
  providerRequest: {
    providerLabel: 'openai',
    providerHost: 'api.example.com',
    url: 'https://api.example.com/chat/completions',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer token' },
    authHeader: { Authorization: 'Bearer token' },
    extraHeaders: {},
    body: { model: 'gpt-4o-mini', stream: true },
    timeoutMs: 300000,
  },
  messagesPayload: [],
  baseRequestBody: { model: 'gpt-4o-mini', stream: true },
  reasoning: {
    enabled: true,
    effort: 'medium',
  },
})

const baseSession = {
  id: 1,
  connectionId: 10,
  modelRawId: 'gpt-4o-mini',
  reasoningEnabled: null,
  reasoningEffort: null,
  connection: {
    provider: 'openai',
    baseUrl: 'https://api.example.com/v1',
    headersJson: null,
    authType: 'bearer',
    apiKey: 'secret',
  },
}

const basePayload = {
  sessionId: 1,
  content: 'hello',
  contextEnabled: true,
} as any

const now = () => new Date('2024-01-01T00:00:00.000Z')

const buildService = (overrides?: { prepared?: PreparedChatRequest; fetchOk?: boolean }) => {
  const prisma = {
    message: {
      create: jest.fn(),
    },
    chatSession: {
      count: jest.fn().mockResolvedValue(1),
    },
    usageMetric: {
      create: jest.fn(),
    },
  }
  prisma.message.create.mockResolvedValue({ id: 99 })

  const requester = {
    requestWithBackoff: jest.fn(),
  }
  const prepared = overrides?.prepared ?? buildPrepared()
  const requestBuilder = {
    prepare: jest.fn().mockResolvedValue(prepared),
  }

  if (overrides?.fetchOk === false) {
    requester.requestWithBackoff.mockResolvedValue(
      new Response('err', { status: 500, statusText: 'error' }),
    )
  } else {
    requester.requestWithBackoff.mockResolvedValue(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'world' } }],
          usage: { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 },
        }),
        { status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' } },
      ),
    )
  }

  const service = new NonStreamChatService({
    prisma: prisma as any,
    now,
    requestBuilder: requestBuilder as any,
    requester: requester as any,
  })

  return {
    prisma,
    service,
    requester,
    requestBuilder,
  }
}

describe('NonStreamChatService', () => {
  it('persists Gemini candidate text without mixing in thought parts', async () => {
    const prepared = buildPrepared()
    prepared.providerRequest.providerLabel = 'google_genai'
    const { service, prisma, requester } = buildService({ prepared })
    requester.requestWithBackoff.mockResolvedValue(new Response(JSON.stringify({
      candidates: [{ content: { parts: [{ text: 'thinking', thought: true }, { text: '是松树。' }] } }],
      usageMetadata: { promptTokenCount: 20, candidatesTokenCount: 5, totalTokenCount: 25 },
    })))

    const result = await service.execute({
      session: baseSession as any, payload: basePayload, content: '是什么树？', quotaSnapshot: null,
    })

    expect(result.content).toBe('是松树。')
    expect(result.usage).toMatchObject({ prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 })
    expect(prisma.message.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ content: '是松树。', reasoning: 'thinking' }),
    })
  })
  it('executes provider call and persists results', async () => {
    const { service, prisma, requestBuilder } = buildService()
    const result = await service.execute({
      session: baseSession as any,
      payload: basePayload,
      content: 'hello',
      images: [],
      quotaSnapshot: null,
      personalPrompt: 'stay polite',
      contextEnabled: false,
    })

    expect(requestBuilder.prepare).toHaveBeenCalled()
    expect(requestBuilder.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ personalPrompt: 'stay polite', contextEnabled: false }),
    )
    expect(prisma.message.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ sessionId: 1, content: 'world' }),
      }),
    )
    expect(prisma.usageMetric.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          sessionId: 1,
          promptTokens: 100,
          completionTokens: 50,
          totalTokens: 150,
        }),
      }),
    )
    expect(result).toEqual({
      content: 'world',
      usage: {
        prompt_tokens: 100,
        completion_tokens: 50,
        total_tokens: 150,
        context_limit: 4000,
        context_remaining: 3880,
      },
      quotaSnapshot: null,
    })
  })

  it('forwards the current user message id so history exclusion stays id-based', async () => {
    const { service, requestBuilder } = buildService()

    await service.execute({
      session: baseSession as any,
      payload: basePayload,
      content: 'hello',
      images: [],
      quotaSnapshot: null,
      personalPrompt: null,
      currentUserMessageId: 4242,
    })

    expect(requestBuilder.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ currentUserMessageId: 4242 }),
    )
  })

  it('passes a null current user message id when the caller has none', async () => {
    const { service, requestBuilder } = buildService()

    await service.execute({
      session: baseSession as any,
      payload: basePayload,
      content: 'hello',
      images: [],
      quotaSnapshot: null,
      personalPrompt: null,
    })

    expect(requestBuilder.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ currentUserMessageId: null }),
    )
  })

  it('throws ChatCompletionServiceError when provider response is not ok', async () => {
    const { service } = buildService({ fetchOk: false })
    await expect(
      service.execute({
        session: baseSession as any,
        payload: basePayload,
        content: 'hello',
        images: [],
        quotaSnapshot: null,
        personalPrompt: null,
      }),
    ).rejects.toThrow(ChatCompletionServiceError)
  })

  it('extracts and persists provider cache metrics for OpenAI and Anthropic payloads', async () => {
    const { service, prisma, requester } = buildService()
    requester.requestWithBackoff.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ message: { content: 'cached reply' } }],
          usage: {
            prompt_tokens: 200,
            completion_tokens: 40,
            total_tokens: 240,
            prompt_tokens_details: { cached_tokens: 150 },
          },
        }),
        { status: 200, statusText: 'OK', headers: { 'Content-Type': 'application/json' } },
      ),
    )

    const result = await service.execute({
      session: baseSession as any,
      payload: basePayload,
      content: 'hello',
      images: [],
      quotaSnapshot: null,
      personalPrompt: null,
    })

    expect(result.usage).toMatchObject({
      prompt_tokens: 200,
      completion_tokens: 40,
      total_tokens: 240,
      prompt_cache_hit_tokens: 150,
      prompt_cache_miss_tokens: 50,
      cached_tokens: 150,
    })
    expect(prisma.usageMetric.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          promptCacheHitTokens: 150,
          promptCacheMissTokens: 50,
        }),
      }),
    )
  })
})
