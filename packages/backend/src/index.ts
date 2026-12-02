import { Hono } from 'hono';
import { compress, COMPRESSIBLE_CONTENT_TYPE_REGEX } from 'hono/compress';
import { cors } from 'hono/cors';
import { logger } from 'hono/logger';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { statSync } from 'node:fs';
import path from 'node:path';
import { CHAT_IMAGE_PUBLIC_PATH, CHAT_IMAGE_STORAGE_ROOT } from './config/storage';
import { createAppContainer } from './container/app-container';

// 导入路由
import { createAuthApi } from './api/auth';
import { createUsersApi } from './api/users';
import { createSessionsApi } from './api/sessions';
import { createChatApi } from './api/chat';
import { createSettingsApi } from './api/settings';
import { createConnectionsApi } from './api/connections';
import { createCatalogApi } from './api/catalog';
import { createOpenAICompatApi } from './api/openai-compatible';
import { scheduleModelCatalogAutoRefresh, setModelCatalogTtlSeconds } from './utils/model-catalog';
import { createTaskTraceApi } from './api/task-trace';
import { setChatConfig } from './modules/chat/chat-common';
import { setAuthContextService } from './services/auth/auth-context-service';
import { setAuthSessionService } from './services/auth/auth-session-service';
import { setModelResolverService } from './utils/model-resolver';
import { createSharesApi } from './api/shares';
import { createBattleApi } from './api/battle';
import { createDocumentsApi } from './api/documents';
import { createKnowledgeBasesApi } from './api/knowledge-bases';
import { getDocumentServices } from './services/document-services-factory';
import { setRAGInitializerDeps, reloadRAGServices } from './services/rag-initializer';
import { createSystemLogsApi } from './api/system-logs';
import { createSkillsApi } from './api/skills';
import { createMcpApi } from './api/mcp';
import { createSecretVaultApi } from './api/secret-vault';
import { createArtifactsApi } from './api/artifacts';
import { createPromptTemplatesApi } from './api/prompt-templates';
import { migrateSimplifiedSettings } from './services/settings/settings-migration';
import { databaseReady } from './db';
import { startLogRetentionCleanup } from './utils/logger';

// 导入中间件
import { errorHandler, notFoundHandler } from './middleware/error';

await databaseReady;
const container = createAppContainer();
const appContext = container.context;
// Settings upgrade completes before RAG/catalog initialization and request handling.
await migrateSimplifiedSettings(appContext.prisma);
setChatConfig(appContext.config);
// 将容器装配的实例接入兼容 setter，避免 middleware/openai-compat 走 fallback 单例
setAuthSessionService(container.authSessionService);
setAuthContextService(container.authContextService);
setModelResolverService(container.modelResolverService);

// SecretVault 与 ChatRequestBuilder 均由容器统一装配（全进程唯一实例）
const secretVault = container.secretVault;
const chatRequestBuilder = container.chatRequestBuilder;

// 设置 RAG 初始化器依赖并启动
setRAGInitializerDeps({ prisma: appContext.prisma, secretVault });
reloadRAGServices();

const app = new Hono();

// 基础中间件
app.use('*', logger());

// CORS 开关与来源配置
// ENABLE_CORS: 默认为 true；为 false 时不注册 CORS 中间件
// CORS_ORIGIN: 允许的来源；未设置时默认为 "*"；当为 "*" 时将自动禁用 credentials
const enableCors = appContext.config.server.corsEnabled
const corsOrigin = appContext.config.server.corsOrigin

if (enableCors) {
  app.use('*', cors({
    origin: corsOrigin,
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'Cache-Control', 'X-Client-Type', 'X-Device-Name'],
    credentials: corsOrigin !== '*',
  }));
} else {
  console.log('⚠️  CORS is disabled by ENABLE_CORS=false')
}

// 响应压缩中间件：复用 Hono 可压缩类型正则，并显式排除 SSE 流（text/event-stream），避免缓冲或破坏首字延迟
const isEventStreamContentType = (contentType: string): boolean =>
  /^\s*text\/event-stream(?:[;\s]|$)/i.test(contentType)

app.use(
  '*',
  compress({
    contentTypeFilter: (contentType) =>
      Boolean(contentType) &&
      !isEventStreamContentType(contentType) &&
      COMPRESSIBLE_CONTENT_TYPE_REGEX.test(contentType),
  }),
);

// 静态文件服务：仅提供聊天图片（/chat-images/*）；前端页面由 Next.js 独立服务
const escapeRegex = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const UUID_FILENAME_REGEX = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

const resolveChatImageCacheControl = (servedPath: string): string | null => {
  const normalized = servedPath.replace(/\\/g, '/')
  if (/(^|\/)profiles\//.test(normalized)) {
    return 'public, max-age=604800, immutable'
  }
  if (
    /(^|\/)(?:generated|battle)\//.test(normalized) ||
    /\b\d{4}\/\d{2}\/\d{2}\//.test(normalized) ||
    UUID_FILENAME_REGEX.test(normalized)
  ) {
    return 'private, max-age=604800, immutable'
  }
  return null
}

const tryDecodeStaticPath = (rawPath: string): string | null => {
  try {
    const decoded = decodeURI(rawPath)
    if (rawPath.includes('%') && decoded !== rawPath.replace(/%25/g, '%')) {
      return null
    }
    if (/(?:^|[\/\\])\.{1,2}(?:$|[\/\\])|[\/\\]{2,}|\\/.test(decoded)) {
      return null
    }
    return decoded
  } catch {
    return null
  }
}

const rewriteChatImagePath = (rawPath: string) =>
  rawPath.replace(new RegExp(`^${escapeRegex(CHAT_IMAGE_PUBLIC_PATH)}`), '')

const chatImageRootResolved = path.resolve(CHAT_IMAGE_STORAGE_ROOT)

const CHAT_IMAGE_CACHE_CONTROL_CTX_KEY = '__chatImageCacheControl'

app.use(`${CHAT_IMAGE_PUBLIC_PATH}/*`, async (c, next) => {
  if (c.req.method !== 'GET' && c.req.method !== 'HEAD') {
    return next()
  }
  const ifModifiedSince = !c.req.header('range') ? c.req.header('if-modified-since') : undefined
  if (ifModifiedSince) {
    const imsMs = Date.parse(ifModifiedSince)
    const decoded = Number.isFinite(imsMs) ? tryDecodeStaticPath(c.req.path) : null
    const rel = decoded ? rewriteChatImagePath(decoded).replace(/^\/+/, '') : ''
    if (rel) {
      const targetPath = path.resolve(chatImageRootResolved, rel)
      if (targetPath === chatImageRootResolved || targetPath.startsWith(chatImageRootResolved + path.sep)) {
        try {
          const stats = statSync(targetPath)
          if (stats.isFile()) {
            const lastModifiedSecMs = Math.floor(stats.mtimeMs / 1000) * 1000
            if (imsMs >= lastModifiedSecMs) {
              c.header('Last-Modified', stats.mtime.toUTCString())
              const cacheControl = resolveChatImageCacheControl(targetPath)
              if (cacheControl) {
                c.header('Cache-Control', cacheControl)
              }
              return c.body(null, 304)
            }
          }
        } catch {
          // 文件不存在或不可读时交由 serveStatic 正常处理
        }
      }
    }
  }

  await next()

  // @hono/node-server 的 serveStatic 在 c.body() 创建 Response 之后才调用 onFound，
  // 若仅在 onFound 中调 c.header() 会落入 #preparedHeaders 而无法写入已创建的 result.headers；
  // 因此在 onFound 标记策略后，由外层中间件在响应返回后补写到最终 c.res。
  const cacheControl = c.get(CHAT_IMAGE_CACHE_CONTROL_CTX_KEY as any) as string | undefined
  if (
    cacheControl &&
    (c.res.status === 200 || c.res.status === 206) &&
    !c.res.headers.has('Cache-Control')
  ) {
    c.header('Cache-Control', cacheControl)
  }
})

app.use(
  `${CHAT_IMAGE_PUBLIC_PATH}/*`,
  serveStatic({
    root: CHAT_IMAGE_STORAGE_ROOT,
    rewriteRequestPath: rewriteChatImagePath,
    onFound: (servedPath, c) => {
      // 头像与聊天附件/生成图/Battle 图均带唯一 UUID 文件名，内容更新会更换路径，可安全使用 immutable 缓存。
      const cacheControl = resolveChatImageCacheControl(servedPath)
      if (cacheControl) {
        c.set(CHAT_IMAGE_CACHE_CONTROL_CTX_KEY as any, cacheControl)
      }
    },
  }),
);

// API路由
app.route('/api/auth', createAuthApi({ config: appContext.config, authService: container.authService }));
app.route('/api/users', createUsersApi({ userService: container.userService }));
app.route(
  '/api/connections',
  createConnectionsApi({ connectionService: container.connectionService }),
);
app.route('/api/catalog', createCatalogApi({ modelCatalogService: container.modelCatalogService }));
app.route('/api/sessions', createSessionsApi({ sessionService: container.sessionService }));
app.route('/api/chat', createChatApi({
  messageRoutes: {
    prisma: appContext.prisma,
    chatService: container.chatService,
    chatMessageQueryService: container.chatMessageQueryService,
  },
  compressionRoutes: {
    chatService: container.chatService,
    conversationCompressionService: container.conversationCompressionService,
  },
  attachmentRoutes: {
    prisma: appContext.prisma,
  },
  streamRoutes: {
    prisma: appContext.prisma,
    secretVault: container.secretVault,
    chatService: container.chatService,
    chatRequestBuilder,
    reasoningCompatibilityService: container.reasoningCompatibilityService,
    providerRequester: container.providerRequester,
    nonStreamFallbackService: container.nonStreamFallbackService,
    assistantProgressService: container.assistantProgressService,
    streamUsageService: container.streamUsageService,
    streamTraceService: container.streamTraceService,
    streamSseService: container.streamSseService,
    conversationCompressionService: container.conversationCompressionService,
    mcpService: container.mcpService,
    extensionInstallService: container.extensionInstallService,
  },
  completionRoutes: {
    prisma: appContext.prisma,
    nonStreamService: container.nonStreamChatService,
    conversationCompressionService: container.conversationCompressionService,
  },
  controlRoutes: {
    prisma: appContext.prisma,
    secretVault,
  },
  usageRoutes: {
    prisma: appContext.prisma,
    chatService: container.chatService,
  },
  titleSummaryRoutes: {
    prisma: appContext.prisma,
    service: container.titleSummaryService,
    settingsService: container.settingsService,
  },
  workspaceRoutes: {
    prisma: appContext.prisma,
    chatService: container.chatService,
    artifactService: container.artifactService,
    workspaceService: container.workspaceService,
  },
}));
app.route('/api/settings', createSettingsApi({
  settingsFacade: container.settingsFacade,
  pythonRuntimeService: container.pythonRuntimeService,
}));
app.route('/api/task-trace', createTaskTraceApi({
  taskTraceService: container.taskTraceService,
  taskTraceFileService: container.taskTraceFileService,
}));
app.route('/api/shares', createSharesApi({
  shareService: container.shareService,
  streamSettingsService: container.streamSettingsService,
}));
app.route('/api/battle', createBattleApi({
  battleService: container.battleService,
  streamSettingsService: container.streamSettingsService,
}));

// 文档路由（RAG 服务状态在请求时动态检查）
app.route('/api/documents', createDocumentsApi({
  chatService: container.chatService,
  resolveServices: () => {
    const services = getDocumentServices();
    if (!services) return null;
    return {
      documentService: services.documentService,
      ragService: services.ragService,
    };
  },
}));

// 知识库路由
app.route('/api/knowledge-bases', createKnowledgeBasesApi(appContext.prisma));

// 系统日志路由
app.route('/api/system-logs', createSystemLogsApi({ systemLogService: container.systemLogService }));
app.route('/api/skills', createSkillsApi({
  prisma: appContext.prisma,
  skillInstaller: container.skillInstaller,
  skillApprovalService: container.skillApprovalService,
  pythonRuntimeService: container.pythonRuntimeService,
}));

app.route('/api/mcp', createMcpApi({
  mcpService: container.mcpService,
  secretVault: container.secretVault,
}));
app.route('/api/secrets', createSecretVaultApi(secretVault));

app.route('/api/artifacts', createArtifactsApi({ artifactService: container.artifactService }));
app.route('/api/prompt-templates', createPromptTemplatesApi({ promptTemplateService: container.promptTemplateService }));

app.route(
  '/v1',
  createOpenAICompatApi({
    modelResolverService: container.modelResolverService,
    messageService: container.openaiCompatMessageService,
    secretVault,
  }),
);

// 根路径
app.get('/', (c) => {
  return c.json({
    success: true,
    message: 'AI Chat Platform Backend API',
    version: process.env.APP_VERSION ?? '2026-08-05 14:37 · 3e16a58',
    docs: '/api/settings/health',
  });
});

// API文档路径
app.get('/api', (c) => {
  return c.json({
    success: true,
    message: 'AI Chat Platform API',
    endpoints: {
      auth: {
        'POST /api/auth/register': '用户注册',
        'POST /api/auth/login': '用户登录',
        'POST /api/auth/refresh': '刷新访问令牌（轮换刷新令牌）',
        'POST /api/auth/logout': '登出并撤销当前会话',
        'GET /api/auth/actor': '获取当前身份与配额上下文',
        'GET /api/auth/me': '获取当前用户信息',
        'PUT /api/auth/password': '修改密码（撤销其他设备会话）',
        'GET /api/auth/sessions': '获取当前用户活跃设备会话列表',
        'DELETE /api/auth/sessions/:id': '注销指定设备会话',
        'POST /api/auth/sessions/revoke-others': '注销其他设备会话',
      },
      models: {
        'GET /api/catalog/models': '聚合模型列表（连接，含capabilities）',
        'POST /api/catalog/models/refresh': '刷新聚合模型缓存（管理员）',
        'PUT /api/catalog/models/tags': '保存模型覆写：能力/生成参数/访问策略独立字段（管理员）',
        'DELETE /api/catalog/models/tags': '按字段或整行清除模型覆写（管理员）',
        'GET /api/catalog/models/overrides': '导出所有覆写记录（管理员）',
      },
      connections: {
        'GET /api/connections': '系统端点组列表（管理员，多 Key 视图）',
        'POST /api/connections': '新增系统端点组（管理员，多 Key）',
        'GET /api/connections/export': '导出系统端点组及明文 API Key（管理员）',
        'POST /api/connections/import': '导入系统端点组，按端点签名合并 Key（管理员）',
        'PUT /api/connections/:id': '更新系统端点组（管理员，多 Key）',
        'DELETE /api/connections/:id': '删除系统端点组（管理员，多 Key）',
        'POST /api/connections/verify': '并发验证端点组下的 Key',
      },
      sessions: {
        'GET /api/sessions': '获取会话列表',
        'POST /api/sessions': '创建新会话',
        'GET /api/sessions/:id': '获取会话详情',
        'PUT /api/sessions/:id': '更新会话标题',
        'DELETE /api/sessions/:id': '删除会话',
        'DELETE /api/sessions/:id/messages': '清空会话消息',
      },
      promptTemplates: {
        'GET /api/prompt-templates': '获取当前用户提示词模板',
        'POST /api/prompt-templates': '创建提示词模板',
        'PUT /api/prompt-templates/:id': '更新提示词模板',
        'DELETE /api/prompt-templates/:id': '删除提示词模板',
      },
      chat: {
        'GET /api/chat/sessions/:sessionId/messages': '获取会话消息',
        'POST /api/chat/stream': '发送消息（流式响应）',
        'POST /api/chat/completion': '发送消息（非流式响应）',
        'POST /api/chat/stream/cancel': '取消整轮生成',
        'POST /api/chat/stream/stop-tools': '停止后续工具并继续作答',
        'POST /api/chat/stream/research-plan/respond': '研究计划审批响应',
        'POST /api/chat/generate': '统一生成接口（非会话态）',
        'POST /api/chat/regenerate': '重新生成回复',
        'GET /api/chat/usage?sessionId={id}': '查询会话用量聚合',
        'GET /api/chat/sessions/usage': '查询当前用户所有会话用量聚合',
        'GET /api/chat/usage/daily?from&to&sessionId': '按日统计用量（导出报表）',
        'GET /api/chat/sessions/:sessionId/artifacts?messageId=': '列出会话产物',
        'DELETE /api/chat/sessions/:sessionId/workspace': '销毁会话 workspace',
      },
      artifacts: {
        'GET /api/artifacts/:id/download?exp=&sig=': '下载会话产物（带签名与过期校验）',
      },
      settings: {
        'GET /api/settings/system': '获取系统设置（管理员）',
        'PUT /api/settings/system': '更新系统设置（管理员）',
        'GET /api/settings/personal': '获取个人设置',
        'PUT /api/settings/personal': '更新个人设置',
        'GET /api/settings/setup-status': '获取初始化向导状态',
        'POST /api/settings/setup-state': '更新初始化向导状态（管理员）',
        'GET /api/settings/python-runtime': '获取受管 Python 运行环境状态（管理员）',
        'PUT /api/settings/python-runtime/indexes': '更新 Python 索引配置（管理员）',
        'POST /api/settings/python-runtime/install': '安装 Python 依赖（管理员）',
        'POST /api/settings/python-runtime/uninstall': '卸载 Python 包（管理员）',
        'POST /api/settings/python-runtime/reconcile': '按激活 Skill 依赖校验 Python 环境（管理员）',
        'GET /api/settings/app-info': '获取应用信息',
        'GET /api/settings/health': '健康检查',
      },
      users: {
        'GET /api/users': '获取用户列表（管理员）',
        'GET /api/users/:id': '获取用户详情（管理员）',
        'PUT /api/users/:id/role': '更新用户角色（管理员）',
        'DELETE /api/users/:id': '删除用户（管理员）',
      },
      documents: {
        'GET /api/documents/supported-types': '获取支持的文件类型',
        'POST /api/documents/upload': '上传文档（需开启RAG）',
        'GET /api/documents': '获取文档列表（需开启RAG）',
        'GET /api/documents/:id': '获取文档详情（需开启RAG）',
        'DELETE /api/documents/:id': '删除文档（需开启RAG）',
        'POST /api/documents/:id/attach': '附加文档到会话（需开启RAG）',
        'DELETE /api/documents/:id/detach/:sessionId': '从会话移除文档（需开启RAG）',
        'GET /api/documents/session/:sessionId': '获取会话文档列表（需开启RAG）',
        'POST /api/documents/search': 'RAG 文档搜索（需开启RAG）',
      },
      battle: {
        'POST /api/battle/stream': '执行模型大乱斗（SSE）',
        'GET /api/battle/runs': '获取乱斗历史列表',
        'GET /api/battle/runs/:id': '获取乱斗详情',
        'DELETE /api/battle/runs/:id': '删除乱斗记录',
        'POST /api/battle/runs/:id/cancel': '取消乱斗执行',
        'POST /api/battle/runs/:id/attempts/cancel': '取消单次模型尝试',
        'POST /api/battle/runs/:id/attempts/retry': '重试单次模型尝试',
        'POST /api/battle/runs/:id/share': '创建乱斗分享',
        'GET /api/battle/shares/:token': '查看乱斗分享',
      },
      skills: {
        'GET /api/skills/catalog': 'Skill 目录',
        'POST /api/skills/install': '从 GitHub 安装 Skill（管理员）',
        'GET /api/skills/:skillId/uninstall-plan': '预览卸载 Skill 的 Python 依赖回收计划（管理员）',
        'DELETE /api/skills/:skillId': '卸载 Skill 并自动回收可移除 Python 依赖（管理员）',
        'POST /api/skills/:skillId/versions/:versionId/approve': '审批 Skill 版本（管理员）',
        'POST /api/skills/:skillId/versions/:versionId/activate': '激活 Skill 版本（管理员）',
        'POST /api/skills/bindings': '创建/更新 Skill 绑定（管理员）',
        'GET /api/skills/bindings': '查询 Skill 绑定',
        'DELETE /api/skills/bindings/:bindingId': '删除 Skill 绑定（管理员）',
        'POST /api/skills/approvals/:requestId/respond': '响应 Skill 审批请求（管理员）',
      },
    },
  });
});

// 错误处理中间件
app.notFound(notFoundHandler);
app.onError(errorHandler);

setModelCatalogTtlSeconds(appContext.config.modelCatalog.ttlSeconds);
const stopCatalogRefresh = scheduleModelCatalogAutoRefresh({
  refreshIntervalMs: appContext.config.modelCatalog.refreshIntervalMs,
  secretVault,
});
container.workspaceCleanupService.start();
const stopTaskTraceCleanup = container.taskTraceService.startCleanupScheduler({
  getRetentionDays: async () => (await container.taskTraceConfigService.getConfig()).retentionDays,
  onError: (err) => {
    console.warn('[TaskTrace] scheduled retention cleanup failed:', err instanceof Error ? err.message : err);
  },
});
const stopLogRetentionCleanup = startLogRetentionCleanup();

// 非阻塞：清理超时残留的 workspace Docker 容器，避免孤儿容器吃满宿主
;(async () => {
  try {
    const { dockerExecutor } = await import('./services/workspace/docker-executor')
    await dockerExecutor.cleanupOrphanContainers()
  } catch (err) {
    console.debug(
      '[startup] orphan workspace container cleanup skipped:',
      err instanceof Error ? err.message : err,
    )
  }
})()

// 非阻塞启动检查：诊断 bearer 连接缺少 secretVaultId
;(async () => {
  try {
    const broken = await appContext.prisma.$queryRaw<
      Array<{ id: bigint; provider: string; apiKeyLabel: string | null }>
    >`
      SELECT c.id, g.provider, c."apiKeyLabel"
      FROM connections c
      JOIN connection_groups g ON g.id = c.connection_group_id
      WHERE g."authType" = 'bearer' AND c.secret_vault_id IS NULL
      LIMIT 20
    `
    if (broken.length > 0) {
      console.warn(`\n⚠️  发现 ${broken.length} 个 bearer 连接缺少 secretVaultId，API Key 不可用。`)
      console.warn('   这些连接在发送消息时会返回 400 错误。')
      console.warn('   请在管理后台重新保存这些连接的 API Key，或运行:')
      console.warn('   npx tsx scripts/check-broken-connections.ts\n')
      for (const conn of broken.slice(0, 5)) {
        const label = conn.apiKeyLabel?.trim() ? ` (${conn.apiKeyLabel})` : ''
        console.warn(`     [#${conn.id}] ${conn.provider}${label}`)
      }
      if (broken.length > 5) {
        console.warn(`     ... 还有 ${broken.length - 5} 个`)
      }
    }
  } catch (err) {
    // 启动健康检查不应阻断启动；若查询失败（如表不存在）仅 debug 日志
    console.debug('[startup] broken-connection check skipped:', err instanceof Error ? (err).message : err)
  }
})()

// 启动服务器
// 端口解析：优先 PORT，其次兼容 BACKEND_PORT，最后回退 8001（统一本地/容器内行为）
const port = appContext.config.server.port;
// 容器内 HOSTNAME 会被设置为容器ID，若直接绑定会导致仅监听在容器IP，健康检查访问 localhost 失败。
// 因此仅当显式配置 HOST 时才使用，否则回退到 0.0.0.0 （监听全部接口）。
const bindHost = appContext.config.server.host;
const displayHost = appContext.config.server.displayHost;

console.log(`🚀 AI Chat Platform Backend starting on ${displayHost}:${port}`);
console.log(`📍 Environment: ${process.env.NODE_ENV || 'development'}`);
console.log(`🔗 API Base URL (local): http://localhost:${port}/api`);

serve({
  fetch: app.fetch,
  port,
  hostname: bindHost,
}, (info) => {
  const loggingHost = bindHost === '0.0.0.0' ? '0.0.0.0' : displayHost;
  console.log(`✅ Server is listening on http://${loggingHost}:${info.port}`);
  console.log(`📖 API Documentation: http://localhost:${info.port}/api`);
  console.log(`🏥 Health Check: http://localhost:${info.port}/api/settings/health`);
});

// 优雅关闭
process.on('SIGINT', async () => {
  console.log('\n🔄 Gracefully shutting down...');
  try { stopCatalogRefresh(); } catch {}
  try { getDocumentServices()?.cleanupScheduler.stop(); } catch {}
  try { container.workspaceCleanupService.stop(); } catch {}
  try { stopTaskTraceCleanup(); } catch {}
  try { stopLogRetentionCleanup(); } catch {}
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.log('\n🔄 Gracefully shutting down...');
  try { stopCatalogRefresh(); } catch {}
  try { getDocumentServices()?.cleanupScheduler.stop(); } catch {}
  try { container.workspaceCleanupService.stop(); } catch {}
  try { stopTaskTraceCleanup(); } catch {}
  try { stopLogRetentionCleanup(); } catch {}
  process.exit(0);
});

// 兜底：捕获未处理错误，避免静默失败
process.on('unhandledRejection', (reason: any, p) => {
  try {
    console.error('[UnhandledRejection]', reason)
  } catch (_) {}
})
process.on('uncaughtException', (err) => {
  try {
    console.error('[UncaughtException]', err)
  } catch (_) {}
})
