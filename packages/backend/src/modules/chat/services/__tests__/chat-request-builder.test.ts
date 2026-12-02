jest.mock('../../../../utils/providers', () => ({
  ...jest.requireActual('../../../../utils/providers'),
  buildHeaders: jest.fn(async () => ({
    'Content-Type': 'application/json',
    Authorization: 'Bearer mocked',
  })),
  convertOpenAIReasoningPayload: (body: any) => body,
}))

jest.mock('../../../../db', () => ({
  prisma: {},
}))

import { ChatRequestBuilder } from '../../../../agent-runtime/chat-request-builder'
import { resolveContextEnabled } from '../../../../agent-runtime/request-options'
import { ConnectionServiceError } from '../../../../services/connections/connection-service'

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
    secretVaultId: 1,
  },
}

const buildBuilder = () => {
  const prisma = {
    message: {
      findMany: jest.fn(),
    },
    systemSetting: {
      findMany: jest.fn(),
    },
    modelCatalog: {
      findMany: jest.fn(),
    },
  }
  const tokenizer = {
    truncateMessages: jest.fn(),
    countConversationTokens: jest.fn(),
  }
  const resolveContextLimit = jest.fn()
  const resolveCompletionLimit = jest.fn()
  const cleanupExpiredChatImages = jest.fn(() => Promise.resolve())
  const secretVault = { decryptById: jest.fn(() => Promise.resolve('decoded')) }

  const builder = new ChatRequestBuilder({
    prisma: prisma as any,
    tokenizer,
    resolveContextLimit,
    resolveCompletionLimit,
    cleanupExpiredChatImages,
    secretVault: secretVault as any,
  })

  return {
    prisma,
    tokenizer,
    resolveContextLimit,
    resolveCompletionLimit,
    cleanupExpiredChatImages,
    secretVault,
    builder,
  }
}

describe('ChatRequestBuilder', () => {
  it.each(['azure_openai', 'ollama'])('rejects retired %s before loading history or credentials', async (provider) => {
    const { builder, prisma, secretVault } = buildBuilder()
    await expect(builder.prepare({
      session: { ...baseSession, connection: { ...baseSession.connection, provider } } as any,
      payload: { content: 'hello' },
      content: 'hello',
      mode: 'stream',
    })).rejects.toThrow('Unsupported provider')
    expect(prisma.message.findMany).not.toHaveBeenCalled()
    expect(secretVault.decryptById).not.toHaveBeenCalled()
  })

  it('builds stream request with web-search skill prompt', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([
      { role: 'assistant', content: 'hi', createdAt: new Date('2024-01-01T00:00:00Z') },
    ])
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'provider_timeout_ms', value: '123000' },
      { key: 'reasoning_enabled', value: 'true' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([
      { role: 'assistant', content: 'hi' },
      { role: 'user', content: 'hello' },
    ])
    tokenizer.countConversationTokens.mockResolvedValue(120)
    resolveContextLimit.mockResolvedValue(4000)
    resolveCompletionLimit.mockResolvedValue(2048)

    const prepared = await builder.prepare({
      session: baseSession as any,
      payload: { sessionId: 1, content: 'hello', skills: { enabled: ['web-search'] } } as any,
      content: 'hello',
      images: [],
      mode: 'stream',
    })

    expect(prisma.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ sessionId: 1 }),
      }),
    )
    expect(prepared.promptTokens).toBe(120)
    expect(prepared.providerRequest.url).toContain('/chat/completions')
    expect(prepared.providerRequest.headers.Authorization).toBe('Bearer mocked')
    expect(prepared.messagesPayload[0].role).toBe('system')
    expect(prepared.baseRequestBody.stream).toBe(true)
    expect(prepared.reasoning.enabled).toBe(true)
  })

  it('injects plan-first deep research prompt when web search is active', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: '调研' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(4000)
    resolveCompletionLimit.mockResolvedValue(2048)

    const prepared = await builder.prepare({
      session: baseSession as any,
      payload: {
        sessionId: 1,
        content: '调研 2026 年 AI 芯片竞争格局',
        skills: { builtin: ['deep-research'] },
      } as any,
      content: '调研 2026 年 AI 芯片竞争格局',
      mode: 'stream',
      requestedSkills: { builtin: ['deep-research'], enabled: [] },
      deepResearchWebSearchActive: true,
    })

    const serialized = JSON.stringify(prepared.baseRequestBody.messages)
    expect(serialized).toContain('research_plan')
    expect(serialized).toContain('在收到用户批准之前')
    expect(serialized).toContain('export_pdf')
  })

  it('injects unverified fallback prompt for deep research without search', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: '调研' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(4000)
    resolveCompletionLimit.mockResolvedValue(2048)

    const prepared = await builder.prepare({
      session: baseSession as any,
      payload: {
        sessionId: 1,
        content: '调研 2026 年 AI 芯片竞争格局',
        skills: { builtin: ['deep-research'] },
      } as any,
      content: '调研 2026 年 AI 芯片竞争格局',
      mode: 'stream',
      requestedSkills: { builtin: ['deep-research'], enabled: [] },
      deepResearchWebSearchActive: false,
    })

    const serialized = JSON.stringify(prepared.baseRequestBody.messages)
    expect(serialized).toContain('不要调用 research_plan')
    expect(serialized).toContain('未经联网验证')
  })

  it('applies history upper bound and completion mode for OpenAI provider', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([
      { role: 'assistant', content: 'old', createdAt: new Date('2024-01-01T00:00:00Z') },
    ])
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'provider_timeout_ms', value: '600000' },
      { key: 'reasoning_enabled', value: 'false' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([
      { role: 'assistant', content: 'old' },
      { role: 'user', content: 'replay' },
    ])
    tokenizer.countConversationTokens.mockResolvedValue(80)
    resolveContextLimit.mockResolvedValue(2000)
    resolveCompletionLimit.mockResolvedValue(500)

    const completionSession = {
      ...baseSession,
      connection: {
        ...baseSession.connection,
        provider: 'openai',
      },
    }

    const upperBound = new Date('2024-01-01T00:00:00Z')
    const prepared = await builder.prepare({
      session: completionSession as any,
      payload: { sessionId: 1, content: 'replay', reasoningEnabled: false } as any,
      content: 'replay',
      images: [],
      mode: 'completion',
      historyUpperBound: upperBound,
    })

    expect(prisma.message.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          createdAt: { lte: upperBound },
        }),
      }),
    )
    expect(prepared.reasoning.enabled).toBe(false)
    expect(prepared.providerRequest.url).toContain('/chat/completions')
    expect(prepared.providerRequest.body.stream).toBe(false)
  })

  it('uses session prompt as role layer and appends personal preference as second system message', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'chat_system_prompt', value: 'global prompt' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: 'hi' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(1000)
    resolveCompletionLimit.mockResolvedValue(500)

    const prepared = await builder.prepare({
      session: { ...baseSession, systemPrompt: 'session prompt' } as any,
      payload: { sessionId: 1, content: 'hi' } as any,
      content: 'hi',
      mode: 'stream',
      personalPrompt: 'personal prompt',
    })

    const systemMessages = prepared.messagesPayload.filter((msg: any) => msg.role === 'system')
    expect(systemMessages[0]).toMatchObject({
      role: 'system',
      content: 'session prompt',
    })
    expect(systemMessages[1]).toMatchObject({
      role: 'system',
      content: '[用户个人偏好]\npersonal prompt',
    })
    expect(JSON.stringify(prepared.messagesPayload)).not.toContain('global prompt')
  })

  it('keeps global prompt as role layer and appends personal preference after it', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'chat_system_prompt', value: 'global prompt' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: 'hi' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(1000)
    resolveCompletionLimit.mockResolvedValue(500)

    const prepared = await builder.prepare({
      session: baseSession as any,
      payload: { sessionId: 1, content: 'hi' } as any,
      content: 'hi',
      mode: 'stream',
      personalPrompt: 'personal prompt',
    })

    const systemMessages = prepared.messagesPayload.filter((msg: any) => msg.role === 'system')
    expect(systemMessages[0]).toMatchObject({
      role: 'system',
      content: 'global prompt',
    })
    expect(systemMessages[1]).toMatchObject({
      role: 'system',
      content: '[用户个人偏好]\npersonal prompt',
    })
  })

  it('does not create a preference layer when personal prompt is absent', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'chat_system_prompt', value: 'global prompt' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: 'hi' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(1000)
    resolveCompletionLimit.mockResolvedValue(500)

    const prepared = await builder.prepare({
      session: baseSession as any,
      payload: { sessionId: 1, content: 'hi' } as any,
      content: 'hi',
      mode: 'stream',
    })

    const preferenceMessages = prepared.messagesPayload.filter((msg: any) =>
      typeof msg.content === 'string' && msg.content.startsWith('[用户个人偏好]'),
    )
    expect(preferenceMessages).toHaveLength(0)
  })

  it('keeps all system messages and drops history when context is disabled', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'chat_system_prompt', value: 'global prompt' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: 'hi' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(1000)
    resolveCompletionLimit.mockResolvedValue(500)

    const prepared = await builder.prepare({
      session: baseSession as any,
      payload: { sessionId: 1, content: 'hi' } as any,
      content: 'hi',
      mode: 'stream',
      personalPrompt: 'personal prompt',
      contextEnabled: false,
    })

    expect(prisma.message.findMany).not.toHaveBeenCalled()
    expect(prepared.contextEnabled).toBe(false)
    const systemMessages = prepared.messagesPayload.filter((msg: any) => msg.role === 'system')
    expect(systemMessages[0]).toMatchObject({ role: 'system', content: 'global prompt' })
    expect(systemMessages[1]).toMatchObject({
      role: 'system',
      content: '[用户个人偏好]\npersonal prompt',
    })
    const conversationMessages = prepared.messagesPayload.filter((msg: any) => msg.role !== 'system')
    expect(conversationMessages).toHaveLength(1)
    expect(conversationMessages[0].role).toBe('user')
    expect(JSON.stringify(conversationMessages[0].content)).toContain('hi')
  })

  it('prefers model-specific temperature over system default', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'temperature_default', value: '0.7' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([
      {
        metaJson: '{"fetched_at":"2026-03-14T13:02:53.706Z"}',
        manualOverride: false,
        lastFetchedAt: new Date('2026-03-14T13:02:53.706Z'),
        modelId: 'kimi-k2.5',
        rawId: 'kimi-k2.5',
      },
      {
        metaJson: '{"temperature":1}',
        manualOverride: true,
        lastFetchedAt: new Date('2026-03-14T13:02:53.707Z'),
        modelId: 'kimi-k2.5',
        rawId: 'kimi-k2.5',
      },
    ])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: 'hi' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(1000)
    resolveCompletionLimit.mockResolvedValue(500)

    const prepared = await builder.prepare({
      session: { ...baseSession, modelRawId: 'kimi-k2.5' } as any,
      payload: { sessionId: 1, content: 'hi' } as any,
      content: 'hi',
      mode: 'stream',
    })

    expect(prepared.baseRequestBody.temperature).toBe(1)
  })

  it('adds thinking enabled for deepseek_compat dialect when reasoning is on', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'provider_timeout_ms', value: '60000' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: 'hello' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(4000)
    resolveCompletionLimit.mockResolvedValue(2048)

    const deepseekSession = {
      ...baseSession,
      connection: {
        ...baseSession.connection,
        thinkingDialect: 'deepseek_compat',
      },
    }

    const prepared = await builder.prepare({
      session: deepseekSession as any,
      payload: { sessionId: 1, content: 'hello', reasoningEnabled: true, reasoningEffort: 'high' } as any,
      content: 'hello',
      mode: 'stream',
    })

    expect(prepared.baseRequestBody.thinking).toEqual({ type: 'enabled' })
    expect(prepared.baseRequestBody.reasoning_effort).toBe('high')
    expect(prepared.reasoning.enabled).toBe(true)
  })

  it('adds thinking disabled for deepseek_compat dialect when reasoning is off', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'provider_timeout_ms', value: '60000' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: 'hello' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(4000)
    resolveCompletionLimit.mockResolvedValue(2048)

    const dialectSession = {
      ...baseSession,
      connection: {
        ...baseSession.connection,
        thinkingDialect: 'deepseek_compat',
      },
    }

    const prepared = await builder.prepare({
      session: dialectSession as any,
      payload: { sessionId: 1, content: 'hello', reasoningEnabled: false } as any,
      content: 'hello',
      mode: 'stream',
    })

    expect(prepared.baseRequestBody.thinking).toEqual({ type: 'disabled' })
    expect(prepared.baseRequestBody.reasoning_effort).toBeUndefined()
    expect(prepared.reasoning.enabled).toBe(false)
  })

  it('does not add thinking parameter when thinkingDialect is off', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'provider_timeout_ms', value: '60000' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: 'hello' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(4000)
    resolveCompletionLimit.mockResolvedValue(2048)

    const prepared = await builder.prepare({
      session: baseSession as any,
      payload: { sessionId: 1, content: 'hello' } as any,
      content: 'hello',
      mode: 'stream',
    })

    expect(prepared.baseRequestBody.thinking).toBeUndefined()
  })

  it('throws ConnectionServiceError(400) when secretVaultId is null on bearer connection', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([
      { key: 'provider_timeout_ms', value: '60000' },
    ])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: 'hello' }])
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(4000)
    resolveCompletionLimit.mockResolvedValue(2048)

    const brokenSession = {
      ...baseSession,
      connection: {
        ...baseSession.connection,
        secretVaultId: null,
      },
    }

    await expect(builder.prepare({
      session: brokenSession as any,
      payload: { sessionId: 1, content: 'hello' } as any,
      content: 'hello',
      mode: 'stream',
    })).rejects.toMatchObject({ statusCode: 400, message: '连接缺少 secretVaultId，无法获取 API Key' })
  })
})

describe('ChatRequestBuilder.prepare images', () => {
  // tokenizer.truncateMessages 透传输入，确保历史消息与用户内容都会进入最终 payload
  const passthroughTokenizer = (tokenizer: any) => {
    tokenizer.truncateMessages.mockImplementation(async (messages: any[]) => messages)
    tokenizer.countConversationTokens.mockResolvedValue(10)
  }

  it('passes images straight through without any transcription prefix', async () => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue([])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    passthroughTokenizer(tokenizer)
    resolveContextLimit.mockResolvedValue(1000)
    resolveCompletionLimit.mockResolvedValue(500)

    const prepared = await builder.prepare({
      session: baseSession as any,
      payload: { sessionId: 1, content: '看看这张图' } as any,
      content: '看看这张图',
      images: [{ data: 'aGk=', mime: 'image/png' }],
      mode: 'stream',
    })
    const messages: any[] = prepared.baseRequestBody.messages
    const last = messages[messages.length - 1]
    const serialized = JSON.stringify(last.content)
    // 图片一律透传，用户消息前缀不再注入转写描述或工具流附件提示
    expect(serialized).toContain('image_url')
    expect(serialized).not.toContain('[图片转写描述]')
    expect(serialized).not.toContain('[用户附件]')
    expect(serialized).toContain('看看这张图')
  })
})

describe('resolveContextEnabled', () => {
  it('falls back to actor preference when payload omits the flag', () => {
    expect(resolveContextEnabled({ actorContextEnabled: false })).toBe(false)
    expect(resolveContextEnabled({ actorContextEnabled: true })).toBe(true)
  })

  it('lets an explicit payload value override the actor preference', () => {
    expect(resolveContextEnabled({ payloadContextEnabled: true, actorContextEnabled: false })).toBe(true)
    expect(resolveContextEnabled({ payloadContextEnabled: false, actorContextEnabled: true })).toBe(false)
  })

  it('defaults to true when neither source provides a value', () => {
    expect(resolveContextEnabled({})).toBe(true)
    expect(resolveContextEnabled({ actorContextEnabled: null })).toBe(true)
  })
})

describe('ChatRequestBuilder model parameter and timeout contract', () => {
  const prepareWith = async (options: {
    settings?: Array<{ key: string; value: string }>
    session?: any
    payload?: Record<string, any>
    completionLimit?: number | null
    promptTokens?: number
    contextLimit?: number
  } = {}) => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue(options.settings ?? [])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    tokenizer.truncateMessages.mockResolvedValue([{ role: 'user', content: 'hi' }])
    tokenizer.countConversationTokens.mockResolvedValue(options.promptTokens ?? 10)
    resolveContextLimit.mockResolvedValue(options.contextLimit ?? 1000)
    resolveCompletionLimit.mockResolvedValue(
      options.completionLimit === undefined ? 500 : options.completionLimit,
    )
    return builder.prepare({
      session: options.session ?? (baseSession as any),
      payload: { sessionId: 1, content: 'hi', ...(options.payload ?? {}) } as any,
      content: 'hi',
      mode: 'stream',
    })
  }

  const anthropicSession = (modelRawId: string) => ({
    ...baseSession,
    modelRawId,
    connection: { ...baseSession.connection, provider: 'anthropic', baseUrl: 'https://api.anthropic.com/v1' },
  })

  it('omits effort the protocol cannot express instead of sending it', async () => {
    const prepared = await prepareWith({
      settings: [
        { key: 'reasoning_enabled', value: 'true' },
        { key: 'openai_reasoning_effort', value: 'none' },
      ],
      session: anthropicSession('claude-opus-5-5'),
    })
    expect(prepared.baseRequestBody.reasoning_effort).toBeUndefined()
    expect(prepared.providerRequest.body.output_config).toBeUndefined()
  })

  it('maps a deepseek-compat effort to the documented value and drops temperature while thinking is on', async () => {
    const prepared = await prepareWith({
      settings: [{ key: 'reasoning_enabled', value: 'true' }],
      session: {
        ...baseSession,
        reasoningEffort: 'medium',
        connection: { ...baseSession.connection, thinkingDialect: 'deepseek_compat' },
      },
    })
    expect(prepared.baseRequestBody.reasoning_effort).toBe('high')
    expect(prepared.baseRequestBody.thinking).toEqual({ type: 'enabled' })
    expect(prepared.baseRequestBody.temperature).toBeUndefined()
  })

  it('leaves effort and thinking silent by default', async () => {
    const prepared = await prepareWith({ settings: [{ key: 'reasoning_enabled', value: 'true' }] })
    expect(prepared.baseRequestBody.reasoning_effort).toBeUndefined()
    expect(prepared.baseRequestBody.thinking).toBeUndefined()
  })

  it('omits max_tokens instead of reusing the context window when no output limit is known', async () => {
    const prepared = await prepareWith({
      completionLimit: null,
      promptTokens: 100,
      contextLimit: 4000,
    })
    expect(prepared.appliedMaxTokens).toBeNull()
    expect(prepared.baseRequestBody.max_tokens).toBeUndefined()
    expect(prepared.providerRequest.body.max_tokens).toBeUndefined()
  })

  it('supplies the conservative Anthropic max_tokens requirement instead of the context window', async () => {
    const prepared = await prepareWith({
      completionLimit: null,
      promptTokens: 100,
      contextLimit: 200000,
      session: anthropicSession('claude-opus-5-5'),
    })
    expect(prepared.appliedMaxTokens).toBe(4096)
    expect(prepared.providerRequest.body.max_tokens).toBe(4096)
  })

  it('bounds the Anthropic auto limit by the remaining context budget', async () => {
    const prepared = await prepareWith({
      completionLimit: null,
      promptTokens: 3900,
      contextLimit: 4000,
      session: anthropicSession('claude-opus-5-5'),
    })
    expect(prepared.appliedMaxTokens).toBe(100)
    expect(prepared.providerRequest.body.max_tokens).toBe(100)
  })

  it('keeps an explicit limit over the protocol auto value', async () => {
    const prepared = await prepareWith({
      completionLimit: 8000,
      promptTokens: 100,
      contextLimit: 200000,
      session: anthropicSession('claude-opus-5-5'),
    })
    expect(prepared.providerRequest.body.max_tokens).toBe(8000)
  })

  it('refuses to send a request over a legacy session connection', async () => {
    await expect(
      prepareWith({ session: { ...baseSession, connection: { ...baseSession.connection, authType: 'session' } } }),
    ).rejects.toThrow(/Session/)
  })

  it('does not send effort to an Anthropic model outside the official support list', async () => {
    const prepared = await prepareWith({
      settings: [{ key: 'reasoning_enabled', value: 'true' }],
      session: anthropicSession('claude-sonnet-4-5'),
      payload: { reasoningEffort: 'high' },
    })
    expect(prepared.baseRequestBody.reasoning_effort).toBeUndefined()
    expect(prepared.providerRequest.body.output_config).toBeUndefined()
    expect(prepared.providerRequest.body.thinking).toBeUndefined()
  })

  it('sends Anthropic effort through output_config only for a supported model', async () => {
    const prepared = await prepareWith({
      settings: [{ key: 'reasoning_enabled', value: 'true' }],
      session: anthropicSession('claude-opus-5-5'),
      payload: { reasoningEffort: 'high' },
    })
    expect(prepared.providerRequest.body.output_config).toEqual({ effort: 'high' })
  })

  describe('provider timeout resolution', () => {
    const originalEnv = process.env.PROVIDER_TIMEOUT_MS
    afterEach(() => {
      if (originalEnv === undefined) delete process.env.PROVIDER_TIMEOUT_MS
      else process.env.PROVIDER_TIMEOUT_MS = originalEnv
    })

    it('uses the shared 120s default when nothing is configured', async () => {
      delete process.env.PROVIDER_TIMEOUT_MS
      const prepared = await prepareWith()
      expect(prepared.providerRequest.timeoutMs).toBe(120000)
    })

    it('keeps an explicit configured timeout', async () => {
      delete process.env.PROVIDER_TIMEOUT_MS
      const prepared = await prepareWith({ settings: [{ key: 'provider_timeout_ms', value: '60000' }] })
      expect(prepared.providerRequest.timeoutMs).toBe(60000)
    })

    it('clamps a sub-minimum timeout to the settings contract floor', async () => {
      delete process.env.PROVIDER_TIMEOUT_MS
      const prepared = await prepareWith({ settings: [{ key: 'provider_timeout_ms', value: '5000' }] })
      expect(prepared.providerRequest.timeoutMs).toBe(10000)
    })

    it('falls back to the environment value when no system setting exists', async () => {
      process.env.PROVIDER_TIMEOUT_MS = '45000'
      const prepared = await prepareWith()
      expect(prepared.providerRequest.timeoutMs).toBe(45000)
    })
  })
})

describe('ChatRequestBuilder prompt caching & prefix stability', () => {
  const prepareWith = async (options: {
    settings?: Array<{ key: string; value: string }>
    session?: any
    payload?: Record<string, any>
    content?: string
    images?: Array<{ data: string; mime: string }>
    ragContext?: string | null
    personalPrompt?: string | null
    truncatedMessages?: Array<{ role: string; content: any }>
  } = {}) => {
    const { builder, prisma, tokenizer, resolveContextLimit, resolveCompletionLimit } = buildBuilder()
    prisma.message.findMany.mockResolvedValue([])
    prisma.systemSetting.findMany.mockResolvedValue(options.settings ?? [])
    prisma.modelCatalog.findMany.mockResolvedValue([])
    const content = options.content ?? '你好'
    tokenizer.truncateMessages.mockResolvedValue(
      options.truncatedMessages ?? [{ role: 'user', content }],
    )
    tokenizer.countConversationTokens.mockResolvedValue(10)
    resolveContextLimit.mockResolvedValue(4000)
    resolveCompletionLimit.mockResolvedValue(500)
    return builder.prepare({
      session: options.session ?? (baseSession as any),
      payload: { sessionId: 1, content, ...(options.payload ?? {}) } as any,
      content,
      images: options.images ?? [],
      mode: 'stream',
      ragContext: options.ragContext ?? null,
      personalPrompt: options.personalPrompt ?? null,
    })
  }

  it('appends [参考文档] and [当前时间: ...] as a trailing text block without mutating the first user block', async () => {
    const prepared = await prepareWith({
      content: '请总结重点',
      ragContext: '第一段参考文档',
    })
    const lastMessage = prepared.messagesPayload[prepared.messagesPayload.length - 1]
    expect(lastMessage.role).toBe('user')
    expect(Array.isArray(lastMessage.content)).toBe(true)
    expect(lastMessage.content).toHaveLength(2)
    expect(lastMessage.content[0]).toEqual({ type: 'text', text: '请总结重点' })
    expect(lastMessage.content[1].type).toBe('text')
    expect(lastMessage.content[1].text).toContain('[参考文档]\n第一段参考文档')
    expect(lastMessage.content[1].text).toContain('[当前时间:')
  })

  it('appends suffix with double newline when last user message content is a plain string', async () => {
    const prepared = await prepareWith({
      content: '',
      truncatedMessages: [{ role: 'user', content: '纯文本历史问题' }],
      ragContext: '参考资料',
    })
    const lastMessage = prepared.messagesPayload[prepared.messagesPayload.length - 1]
    expect(lastMessage.role).toBe('user')
    expect(typeof lastMessage.content).toBe('string')
    expect(lastMessage.content.startsWith('纯文本历史问题\n\n[参考文档]\n参考资料\n\n[当前时间:')).toBe(true)
  })

  it('strips both {day time} and {localTime} dynamic timestamps from system prompts', async () => {
    const prepared = await prepareWith({
      session: {
        ...baseSession,
        systemPrompt: '今天日期是 {day time}，当前时间是 {localTime}，请保持专业回答',
      },
      personalPrompt: '时间：{localTime}\n请简洁输出',
    })
    const systemMessages = prepared.messagesPayload.filter((msg: any) => msg.role === 'system')
    expect(systemMessages[0].content).toBe('请保持专业回答')
    expect(systemMessages[1].content).not.toMatch(/\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}/)
    expect(systemMessages[1].content).toContain('请简洁输出')
  })

  it('keeps literal dates in user-authored prompts while still stripping templated timestamps', async () => {
    const prepared = await prepareWith({
      session: {
        ...baseSession,
        systemPrompt: '请在 2026-12-31 23:59 前完成；今天是 {day time}。',
      },
      personalPrompt: '截止时间：2027-01-15 08:30，请严格遵守。',
    })
    const systemMessages = prepared.messagesPayload.filter((msg: any) => msg.role === 'system')
    expect(systemMessages[0].content).toContain('2026-12-31 23:59')
    expect(systemMessages[0].content).not.toContain('(UTC+')
    expect(systemMessages[1].content).toContain('2027-01-15 08:30')
  })

  it('selects the role layer before dynamic-time cleanup and never falls back to global', async () => {
    const prepared = await prepareWith({
      settings: [{ key: 'chat_system_prompt', value: '全局角色：请用英文回答' }],
      session: { ...baseSession, systemPrompt: '今天日期是 {day time}' },
    })
    const systemMessages = prepared.messagesPayload.filter((msg: any) => msg.role === 'system')
    expect(systemMessages.some((msg: any) => String(msg.content).includes('全局角色'))).toBe(false)
    expect(systemMessages.some((msg: any) => String(msg.content).includes('今天日期是'))).toBe(false)
  })

  it('removes dynamic time placeholders without touching hand-written timestamps with UTC offsets', async () => {
    const prepared = await prepareWith({
      session: {
        ...baseSession,
        systemPrompt: '今天日期是 {day time}；请在 2026-12-31 23:59 (UTC+08:00) 前完成。',
      },
    })
    const systemMessages = prepared.messagesPayload.filter((msg: any) => msg.role === 'system')
    expect(systemMessages[0].content).toBe('请在 2026-12-31 23:59 (UTC+08:00) 前完成。')
  })

  it('strips a bare {localTime} value even when no label precedes the placeholder', async () => {
    const prepared = await prepareWith({
      session: { ...baseSession, systemPrompt: '请记住这一刻：{localTime}，然后开始回答' },
    })
    const systemMessages = prepared.messagesPayload.filter((msg: any) => msg.role === 'system')
    expect(systemMessages[0].content).not.toMatch(/\d{4}-\d{2}-\d{2}\s\d{2}:\d{2}/)
    expect(systemMessages[0].content).toContain('然后开始回答')
  })

  it('auto-sets session prompt_cache_key for openai_responses and official OpenAI hosts only', async () => {
    const responsesPrepared = await prepareWith({
      session: {
        ...baseSession,
        id: 42,
        connection: { ...baseSession.connection, provider: 'openai_responses', baseUrl: 'https://relay.example.com/v1' },
      },
    })
    expect(responsesPrepared.baseRequestBody.prompt_cache_key).toBe('aichat:session:42')

    const officialOpenAiPrepared = await prepareWith({
      session: {
        ...baseSession,
        id: 77,
        connection: { ...baseSession.connection, provider: 'openai', baseUrl: 'https://api.openai.com/v1' },
      },
    })
    expect(officialOpenAiPrepared.baseRequestBody.prompt_cache_key).toBe('aichat:session:77')

    const thirdPartyOpenAiPrepared = await prepareWith({
      session: {
        ...baseSession,
        id: 77,
        connection: { ...baseSession.connection, provider: 'openai', baseUrl: 'https://api.example.com/v1' },
      },
    })
    expect(thirdPartyOpenAiPrepared.baseRequestBody.prompt_cache_key).toBeUndefined()
  })

  it('respects explicit custom_body.prompt_cache_key override and null deletion', async () => {
    const customPrepared = await prepareWith({
      session: {
        ...baseSession,
        id: 42,
        connection: { ...baseSession.connection, provider: 'openai_responses', baseUrl: 'https://api.openai.com/v1' },
      },
      payload: { custom_body: { prompt_cache_key: 'manual-key' } },
    })
    expect(customPrepared.baseRequestBody.prompt_cache_key).toBe('manual-key')

    const disabledPrepared = await prepareWith({
      session: {
        ...baseSession,
        id: 42,
        connection: { ...baseSession.connection, provider: 'openai_responses', baseUrl: 'https://api.openai.com/v1' },
      },
      payload: { custom_body: { prompt_cache_key: null } },
    })
    expect('prompt_cache_key' in disabledPrepared.baseRequestBody).toBe(false)
  })
})