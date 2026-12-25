// message 表是占位消息写回的必经入口（assistant-message-service 直接用真实 prisma）；
// 缺失会让 upsert 抛错并被产品代码吞成 console.warn，掩盖 mock 缺口
jest.mock('../../../../db', () => ({
  prisma: {
    $transaction: jest.fn(),
    message: {
      upsert: jest.fn().mockResolvedValue({ id: 1 }),
      updateMany: jest.fn().mockResolvedValue({ count: 0 }),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  },
}))

// Mock message-service to control createUserMessageWithQuota (called before prepare())
jest.mock('../../services/message-service', () => ({
  __esModule: true,
  createUserMessageWithQuota: jest.fn().mockResolvedValue({
    userMessage: { id: 100, content: 'hello', createdAt: new Date() },
    messageWasReused: false,
    quotaSnapshot: { used: 0, limit: 100, remaining: 100, resetAt: new Date() },
  }),
}))

// Mock quota utils
jest.mock('../../../../services/quota/legacy-utils', () => ({
  __esModule: true,
  consumeActorQuota: jest.fn().mockResolvedValue({ success: true, snapshot: null }),
  serializeQuotaSnapshot: jest.fn().mockReturnValue({}),
}))

// Mock chat-images（服务代理与纯函数已拆分）
jest.mock('../../../../services/attachment/legacy-utils', () => ({
  __esModule: true,
  cleanupExpiredChatImages: jest.fn().mockResolvedValue(undefined),
  loadPersistedChatImages: jest.fn().mockResolvedValue([]),
}))

jest.mock('../../../../utils/chat-images', () => ({
  __esModule: true,
  determineChatImageBaseUrl: jest.fn().mockReturnValue(''),
}))

// Mock task-trace（Recorder 纯工具与配置代理已拆分）
jest.mock('../../../../utils/task-trace', () => ({
  __esModule: true,
  TaskTraceRecorder: {
    create: jest.fn().mockResolvedValue({
      log: jest.fn(),
      isEnabled: jest.fn().mockReturnValue(false),
      finalize: jest.fn().mockResolvedValue(undefined),
      setMessageContext: jest.fn(),
    }),
  },
  summarizeSseLine: jest.fn(),
  // 编排层在 trace 事件参数里调用 truncateString：缺它会在 prepare 之后抛 TypeError
  truncateString: jest.fn((value: string) => value),
}))

jest.mock('../../../../services/task-trace/legacy-utils', () => ({
  __esModule: true,
  shouldEnableTaskTrace: jest.fn().mockResolvedValue({ enabled: false, traceLevel: 'off', config: { idleTimeoutMs: 0, maxEvents: 0 } }),
}))

// Mock stream-state
jest.mock('../../../chat/stream-state', () => ({
  __esModule: true,
  buildPendingCancelKeyByClientId: jest.fn().mockReturnValue('key'),
  buildPendingCancelKeyByMessageId: jest.fn().mockReturnValue('key'),
  cancelStreamMeta: jest.fn().mockReturnValue(true),
  clearPendingCancelMarkers: jest.fn(),
  deriveAssistantClientMessageId: jest.fn().mockReturnValue('assistant-client-id'),
  // assistant-message-service 在创建/更新占位消息时调用；缺失会在每个用例里抛
  // TypeError 并被产品代码吞成 console.warn，从而掩盖 mock 缺口
  ensureAssistantClientMessageId: jest.fn((value?: string | null) =>
    typeof value === 'string' && value.trim().length > 0 ? value.trim() : 'assistant-client-id',
  ),
  hasPendingStreamCancelKey: jest.fn().mockReturnValue(false),
  registerStreamMeta: jest.fn().mockReturnValue({
    streamKey: 'test',
    cancelled: false,
    stopToolsRequested: false,
    runController: new AbortController(),
  }),
  releaseStreamMeta: jest.fn(),
  // 编排器的 shouldStopTools 轮询入口：缺失会在工具轮次后抛 TypeError
  shouldStopTools: jest.fn().mockReturnValue(false),
  updateStreamMetaController: jest.fn(),
  deletePendingStreamCancelKey: jest.fn(),
}))

// Mock document-services-factory
jest.mock('../../../../services/document-services-factory', () => ({
  __esModule: true,
  getDocumentServices: jest.fn().mockReturnValue(null),
}))

// Mock anonymous-cleanup
jest.mock('../../../../services/cleanup/legacy-utils', () => ({
  __esModule: true,
  cleanupAnonymousSessions: jest.fn().mockResolvedValue(undefined),
}))

// Mock rag-context-builder
jest.mock('../../../chat/rag-context-builder', () => ({
  __esModule: true,
  RAGContextBuilder: jest.fn().mockImplementation(() => ({
    hasKnowledgeBases: jest.fn().mockResolvedValue(false),
    enhanceFromKnowledgeBases: jest.fn(),
    buildSystemPrompt: jest.fn(),
  })),
}))

// 匿名会话续期会读写 chatSession 并依赖匿名会话上下文；本文件只验证编排层的
// 知识库角色闸门，续期本身由 share/completion 各自的用例覆盖
jest.mock('../../../chat/chat-common', () => ({
  ...jest.requireActual('../../../chat/chat-common'),
  extendAnonymousSession: jest.fn(async () => {}),
}))

// Mock trace-helpers
jest.mock('../../../../utils/trace-helpers', () => ({
  __esModule: true,
  redactHeadersForTrace: jest.fn().mockReturnValue({}),
  summarizeErrorForTrace: jest.fn().mockReturnValue('error'),
  summarizeBodyForTrace: jest.fn().mockReturnValue('body'),
}))

// Mock api-error-parser
jest.mock('../../../../utils/api-error-parser', () => ({
  __esModule: true,
  parseApiError: jest.fn().mockReturnValue({ message: 'mock error', suggestion: null }),
  getFriendlyErrorMessage: jest.fn().mockReturnValue('mock error'),
}))

// Mock image-generation-response
jest.mock('../../../chat/image-generation-response', () => ({
  __esModule: true,
  createImageGenerationResponse: jest.fn(),
  checkImageGenerationCapability: jest.fn().mockResolvedValue(false),
}))

import { createChatStreamHandler } from '../chat-stream-use-case'
import { ConnectionServiceError } from '../../../../services/connections/connection-service'
import { RAGContextBuilder } from '../../../chat/rag-context-builder'
import { getDocumentServices } from '../../../../services/document-services-factory'

const mockGetDocumentServices = getDocumentServices as unknown as jest.Mock

const createMockContext = (actorOverrides: Record<string, unknown> = {}) => {
  const jsonMock = jest.fn()
  const req: any = {
    valid: jest.fn(() => ({
      sessionId: 1,
      content: 'hello',
      clientMessageId: 'test-client-id',
    })),
    raw: {
      signal: new AbortController().signal,
    },
  }
  const c: any = {
    get: jest.fn((key: string) => {
      if (key === 'actor') {
        return { identifier: 'test-actor', type: 'user', id: 1, personalPrompt: null, ...actorOverrides }
      }
      return undefined
    }),
    req,
    json: jsonMock,
    newResponse: jest.fn(),
    header: jest.fn(),
  }
  return { c, jsonMock }
}

const createMinimalDeps = (overrides: Record<string, unknown> = {}) => {
  const mockPrepare = overrides.mockPrepare ?? jest.fn()
  const baseSession = {
    id: 1,
    connectionId: 10,
    modelRawId: 'gpt-4o-mini',
    connection: {
      id: 10,
      provider: 'openai',
      baseUrl: 'https://api.example.com/v1',
      headersJson: null,
      authType: 'bearer',
      secretVaultId: 1,
    },
  }

  return {
    prisma: {
      message: { findMany: jest.fn().mockResolvedValue([]), findFirst: jest.fn().mockResolvedValue(null), updateMany: jest.fn().mockResolvedValue({ count: 0 }), update: jest.fn().mockResolvedValue({}) },
      systemSetting: { findMany: jest.fn().mockResolvedValue([]), findUnique: jest.fn().mockResolvedValue(null) },
      modelCatalog: { findMany: jest.fn().mockResolvedValue([]) },
      messageGroup: { findMany: jest.fn().mockResolvedValue([]) },
      session: { findUnique: jest.fn().mockResolvedValue(null) },
      connection: { findUnique: jest.fn().mockResolvedValue(null), findMany: jest.fn().mockResolvedValue([]) },
      $transaction: jest.fn(),
    } as any,
    chatService: {
      getSessionWithConnection: jest.fn().mockResolvedValue(baseSession),
    } as any,
    chatRequestBuilder: {
      prepare: mockPrepare,
    } as any,
    reasoningCompatibilityService: {
      decideProtocol: jest.fn().mockResolvedValue({ protocol: 'chat_completions', reason: 'test', profile: null }),
      createAttempt: jest.fn().mockReturnValue(null),
      finalizeAttempt: jest.fn().mockResolvedValue(null),
      markSignal: jest.fn(),
      markReasoningObserved: jest.fn(),
      buildUnavailableNotice: jest.fn(),
      markUnavailable: jest.fn(),
    } as any,
    providerRequester: {
      requestWithBackoff: jest.fn(),
      executeFallback: jest.fn(),
    } as any,
    nonStreamFallbackService: {} as any,
    assistantProgressService: {} as any,
    streamUsageService: {} as any,
    streamTraceService: {
      handleLatexTrace: jest.fn().mockResolvedValue({ latexTraceRecorder: null, latexAuditSummary: null }),
    } as any,
    streamSseService: {
      createEmitter: jest.fn(() => ({
        enqueue: jest.fn(),
        isClosed: jest.fn().mockReturnValue(false),
        markClosed: jest.fn(),
      })),
      startHeartbeat: jest.fn(() => jest.fn()),
    } as any,
    conversationCompressionService: {
      compressIfNeeded: jest.fn().mockResolvedValue({ applied: false, payload: null }),
    } as any,
    ...(overrides.depsOverrides ?? {}),
  }
}

describe('createChatStreamHandler error handling', () => {
  // 只静音本文件预期的错误路径日志（用例故意让 prepare / provider 失败，产品代码会打
  // "Streaming error" 一类错误）；mock 缺口不再靠这里掩盖——占位消息写回所需的
  // stream-state 与 db 导出都已补全。断言失败仍由 jest 报出。
  let consoleErrorSpy: jest.SpyInstance

  beforeAll(() => {
    consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterAll(() => {
    consoleErrorSpy.mockRestore()
  })

  beforeEach(() => {
    jest.clearAllMocks()
  })

  it('returns 400 JSON when chatRequestBuilder.prepare() throws ConnectionServiceError with statusCode 400', async () => {
    const error = new ConnectionServiceError('连接缺少 secretVaultId，无法获取 API Key', 400)
    const mockPrepare = jest.fn().mockRejectedValue(error)
    const deps = createMinimalDeps({ mockPrepare })
    const { c, jsonMock } = createMockContext()

    const handler = createChatStreamHandler(deps)
    const response = await handler(c)

    expect(jsonMock).toHaveBeenCalled()
    const jsonCallArgs = jsonMock.mock.calls[0]
    expect(jsonCallArgs[0]).toMatchObject({ success: false, error: '连接缺少 secretVaultId，无法获取 API Key' })
    expect(jsonCallArgs[1]).toBe(400)
    expect(response).toBe(jsonMock.mock.results[0]?.value ?? response)
  })

  it('resolves context preference from the actor once and reuses it for the compression gate and request build', async () => {
    const mockPrepare = jest.fn().mockRejectedValue(new Error('stop after wiring check'))
    const deps = createMinimalDeps({ mockPrepare })
    const { c } = createMockContext({ contextEnabled: false })

    const handler = createChatStreamHandler(deps)
    await handler(c)

    expect(deps.conversationCompressionService.compressIfNeeded).not.toHaveBeenCalled()
    expect(mockPrepare.mock.calls[0][0].contextEnabled).toBe(false)
  })

  it('passes the persisted user message id so history exclusion stays id-based', async () => {
    const mockPrepare = jest.fn().mockRejectedValue(new Error('stop after wiring check'))
    const deps = createMinimalDeps({ mockPrepare })
    const { c } = createMockContext()

    const handler = createChatStreamHandler(deps)
    await handler(c)

    // message-service mock 固定返回 id 100 的用户消息
    expect(mockPrepare.mock.calls[0][0].currentUserMessageId).toBe(100)
  })

  it('passes resolved agent webSearchConfig into prepare (settings overrides and vault key)', async () => {
    const mockPrepare = jest.fn().mockRejectedValue(new Error('stop after wiring check'))
    const secretVault = {
      getSecretView: jest.fn(async () => ({
        scope: 'system', scopeId: 'system', kind: 'api_key',
        refType: 'web_search', refId: 'deepseek', hasValue: true,
      })),
      decryptById: jest.fn(async () => 'stream-deepseek-key'),
    }
    const deps = createMinimalDeps({
      mockPrepare,
      depsOverrides: {
        secretVault,
        prisma: {
          ...createMinimalDeps().prisma,
          systemSetting: {
            findMany: jest.fn().mockResolvedValue([
              { key: 'web_search_agent_enable', value: 'true' },
              { key: 'web_search_enabled_engines', value: 'deepseek' },
              { key: 'web_search_deepseek_secret_id', value: '7' },
            ]),
            findUnique: jest.fn().mockResolvedValue(null),
          },
        },
      },
    })
    const { c } = createMockContext()
    c.req.valid = jest.fn(() => ({
      sessionId: 1,
      content: 'hello',
      clientMessageId: 'test-client-id',
      skills: {
        builtin: ['web-search'],
        overrides: { 'web-search': { resultLimit: 2 } },
      },
    }))

    await createChatStreamHandler(deps)(c)

    const passed = mockPrepare.mock.calls[0][0].webSearchConfig
    expect(passed).toMatchObject({
      enabled: true,
      engines: ['deepseek'],
      apiKeys: { deepseek: 'stream-deepseek-key' },
      resultLimit: 2,
    })
  })

  it('keeps the compression gate on when the account preference is enabled', async () => {
    const mockPrepare = jest.fn().mockRejectedValue(new Error('stop after wiring check'))
    const deps = createMinimalDeps({ mockPrepare })
    // 默认 actor 不含 contextEnabled：解析应回落到 true，压缩门保持开启
    const { c } = createMockContext()

    const handler = createChatStreamHandler(deps)
    await handler(c)

    expect(deps.conversationCompressionService.compressIfNeeded).toHaveBeenCalled()
    expect(mockPrepare.mock.calls[0][0].contextEnabled).toBe(true)
  })

  it('returns 500 JSON for plain Error (no statusCode)', async () => {
    const mockPrepare = jest.fn().mockRejectedValue(new Error('some internal error'))
    const deps = createMinimalDeps({ mockPrepare })
    const { c, jsonMock } = createMockContext()

    const handler = createChatStreamHandler(deps)
    const response = await handler(c)

    expect(jsonMock).toHaveBeenCalled()
    const jsonCallArgs = jsonMock.mock.calls[0]
    expect(jsonCallArgs[0]).toMatchObject({ success: false, error: 'Failed to process chat request' })
    expect(jsonCallArgs[1]).toBe(500)
  })

  it('passes images straight into prepare without any vision fields (interface contract)', async () => {
    const mockPrepare = jest.fn().mockResolvedValue({
      promptTokens: 10,
      contextLimit: 100,
      contextRemaining: 90,
      contextEnabled: true,
      systemSettings: {},
      messagesPayload: [],
      baseRequestBody: {},
      providerRequest: {
        providerLabel: 'openai',
        authHeader: {},
        extraHeaders: {},
        providerHost: 'api.example.com',
        timeoutMs: 60000,
      },
      reasoning: { enabled: false, effort: 'medium' },
    })
    const deps = createMinimalDeps({
      mockPrepare,
      depsOverrides: {
        // 标准流后续走到 provider 请求失败路径：mock 掉进度持久化与非流式兜底，
        // 避免真实实现抛错导致 start() 挂起/未处理拒绝
        assistantProgressService: {
          persistProgress: jest.fn().mockResolvedValue({ recovered: false, messageId: null }),
        } as any,
        nonStreamFallbackService: {
          execute: jest.fn().mockResolvedValue(null),
        } as any,
        providerRequester: {
          requestWithBackoff: jest.fn().mockRejectedValue(new Error('provider error')),
          executeFallback: jest.fn(),
        } as any,
      },
    })
    const { c } = createMockContext()
    c.req.valid = jest.fn(() => ({
      sessionId: 1,
      content: 'hello',
      clientMessageId: 'test-client-id',
      images: [{ data: 'aGk=', mime: 'image/png' }],
    }))

    const handler = createChatStreamHandler(deps)
    await handler(c)

    // 契约用例：验证 prepare 的入参形状（图片原样透传、四个转写字段不存在），不声称覆盖写回路径；
    // 对旧实现的区分力由下面四条 not.toHaveProperty 承担
    const prepareArg = mockPrepare.mock.calls[0][0]
    expect(prepareArg.images).toEqual([{ data: 'aGk=', mime: 'image/png' }])
    expect(prepareArg).not.toHaveProperty('mainModelVision')
    expect(prepareArg).not.toHaveProperty('visionTranscriptionPrefix')
    expect(prepareArg).not.toHaveProperty('visionAttachmentImageCount')
    expect(prepareArg).not.toHaveProperty('historyImageDescriptions')
  })

  it('delivers native Gemini SSE text and does not retry after a valid answer', async () => {
    const providerRequest = {
      providerLabel: 'google_genai', providerHost: 'provider.example',
      url: 'https://provider.example/models/gemini:streamGenerateContent?alt=sse',
      authHeader: {}, extraHeaders: {}, timeoutMs: 60000,
    }
    const mockPrepare = jest.fn().mockResolvedValue({
      promptTokens: 10, contextLimit: 100, contextRemaining: 90, contextEnabled: true,
      systemSettings: {}, messagesPayload: [], baseRequestBody: {}, providerRequest,
      reasoning: { enabled: false, effort: 'medium' },
    })
    const deps = createMinimalDeps({
      mockPrepare,
      depsOverrides: {
        providerRequester: {
          requestWithBackoff: jest.fn().mockResolvedValue(new Response([
            'data: {"candidates":[{"content":{"parts":[{"text":"是松树。"}]}}]}\n\n',
            'data: {"candidates":[{"finishReason":"STOP"}],"usageMetadata":{"totalTokenCount":25}}\n\n',
          ].join(''), { headers: { 'Content-Type': 'text/event-stream' } })),
        },
        assistantProgressService: {
          persistProgress: jest.fn().mockResolvedValue({ recovered: false, messageId: null }),
        },
        nonStreamFallbackService: { execute: jest.fn().mockResolvedValue(null) },
        streamUsageService: {
          finalize: jest.fn().mockResolvedValue({
            assistantMessageId: 1,
            finalUsage: { prompt: 10, completion: 15, total: 25, contextLimit: 100 },
          }),
        },
      },
    })
    const { c } = createMockContext()
    c.newResponse.mockImplementation((body: ReadableStream) => new Response(body))
    const enqueue = jest.fn().mockReturnValue(true)
    deps.streamSseService.createEmitter.mockReturnValue({
      enqueue, isClosed: jest.fn().mockReturnValue(false), markClosed: jest.fn(),
    })

    const response = await createChatStreamHandler(deps)(c)
    await response.text()

    expect(enqueue).toHaveBeenCalledWith(expect.stringContaining('"content":"是松树。"'))
    expect(enqueue).toHaveBeenCalledWith(expect.stringContaining('"reason":"STOP"'))
    expect(enqueue).toHaveBeenCalledWith(expect.stringContaining('"type":"complete"'))
    expect(deps.nonStreamFallbackService.execute).not.toHaveBeenCalled()
  })
})
describe('知识库功能闸门按调用方角色放行', () => {
  const RAGContextBuilderMock = RAGContextBuilder as unknown as jest.Mock

  // 每次用例前重建干净的构造器实现，避免 mockImplementationOnce 队列跨用例残留
  beforeEach(() => {
    RAGContextBuilderMock.mockReset()
    RAGContextBuilderMock.mockImplementation(() => ({
      hasKnowledgeBases: jest.fn().mockResolvedValue(false),
      enhanceFromKnowledgeBases: jest.fn(),
      buildSystemPrompt: jest.fn(),
    }))
    mockGetDocumentServices.mockReset()
    mockGetDocumentServices.mockReturnValue(null)
  })

  const buildRagHarness = () => {
    const hasKnowledgeBases = jest.fn().mockResolvedValue(true)
    const enhanceFromKnowledgeBases = jest.fn().mockResolvedValue({ context: '', result: { hits: [] } })
    const buildSystemPrompt = jest.fn().mockReturnValue('')
    RAGContextBuilderMock.mockImplementation(() => ({
      hasKnowledgeBases,
      enhanceFromKnowledgeBases,
      buildSystemPrompt,
    }))
    mockGetDocumentServices.mockReturnValue({
      ragService: {},
      documentService: {},
      enhancedRagService: null,
    } as any)
    return { hasKnowledgeBases, enhanceFromKnowledgeBases }
  }

  const buildHandler = (actorOverrides: Record<string, unknown> = {}) => {
    const mockPrepare = jest.fn().mockRejectedValue(new Error('stop after RAG wiring check'))
    const deps = createMinimalDeps({ mockPrepare })
    const { c } = createMockContext(actorOverrides)
    c.req.valid = jest.fn(() => ({
      sessionId: 1,
      content: 'hello',
      clientMessageId: 'test-client-id',
      knowledgeBaseIds: [3, 4],
    }))
    return { handler: createChatStreamHandler(deps), c, mockPrepare }
  }

  it('注册用户：闸门收到 isAnonymous=false / isAdmin=false', async () => {
    const { hasKnowledgeBases } = buildRagHarness()
    const { handler, c } = buildHandler()

    await handler(c)

    expect(hasKnowledgeBases).toHaveBeenCalledWith([3, 4], { isAnonymous: false, isAdmin: false })
  })

  it('管理员：闸门收到 isAdmin=true，不受用户策略拦截', async () => {
    const { hasKnowledgeBases } = buildRagHarness()
    const { handler, c } = buildHandler({ role: 'ADMIN' })

    await handler(c)

    expect(hasKnowledgeBases).toHaveBeenCalledWith([3, 4], { isAnonymous: false, isAdmin: true })
  })

  it('匿名访客：闸门收到 isAnonymous=true', async () => {
    const { hasKnowledgeBases } = buildRagHarness()
    const { handler, c } = buildHandler({ type: 'anonymous' })

    await handler(c)

    expect(hasKnowledgeBases).toHaveBeenCalledWith([3, 4], { isAnonymous: true, isAdmin: false })
  })

  it('策略拒绝（闸门返回 false）时不检索知识库', async () => {
    const { hasKnowledgeBases, enhanceFromKnowledgeBases } = buildRagHarness()
    hasKnowledgeBases.mockResolvedValue(false)
    const { handler, c } = buildHandler({ type: 'anonymous' })

    await handler(c)

    expect(hasKnowledgeBases).toHaveBeenCalledTimes(1)
    expect(enhanceFromKnowledgeBases).not.toHaveBeenCalled()
  })

  it('管理员也受功能总闸约束：闸门返回 false 时不检索', async () => {
    const { hasKnowledgeBases, enhanceFromKnowledgeBases } = buildRagHarness()
    hasKnowledgeBases.mockResolvedValue(false)
    const { handler, c } = buildHandler({ role: 'ADMIN' })

    await handler(c)

    expect(hasKnowledgeBases).toHaveBeenCalledWith([3, 4], { isAnonymous: false, isAdmin: true })
    expect(enhanceFromKnowledgeBases).not.toHaveBeenCalled()
  })

  it('闸门放行时按会话知识库检索', async () => {
    const { enhanceFromKnowledgeBases } = buildRagHarness()
    const { handler, c } = buildHandler()

    await handler(c)

    expect(enhanceFromKnowledgeBases).toHaveBeenCalledWith([3, 4], 'hello')
  })

  it('闸门抛错时降级为无 RAG，不中断请求', async () => {
    const { hasKnowledgeBases, enhanceFromKnowledgeBases } = buildRagHarness()
    hasKnowledgeBases.mockRejectedValue(new Error('kb policy read failed'))
    const { handler, c, mockPrepare } = buildHandler()

    await handler(c)

    expect(enhanceFromKnowledgeBases).not.toHaveBeenCalled()
    expect(mockPrepare).toHaveBeenCalled()
  })
})
