/**
 * 工具处理器策略模式 - 类型定义
 */

import type { WebSearchHit } from '../utils/web-search'
import type { ToolImageEvidence } from '../utils/tool-image-evidence'
import type { ExtensionInstallServiceLike } from '../modules/extensions/types'

/**
 * 工具调用参数
 */
export interface ToolCall {
  id?: string
  type?: string
  function?: { name?: string; arguments?: string }
}

/**
 * 工具日志条目详情
 */
export interface ToolLogDetails {
  code?: string
  input?: string
  stdout?: string
  stderr?: string
  exitCode?: number | null
  durationMs?: number
  truncated?: boolean
  [key: string]: unknown
}

/**
 * 工具调用上下文 - 处理器需要的环境信息
 */
export interface ToolCallContext {
  sessionId: number
  actorIdentifier?: string
  actorUserId?: number | null
  messageId?: number | null
  battleRunId?: number | null
  provider?: string
  connectionId?: number | null
  modelRawId?: string | null
  modelCapabilities?: {
    vision?: boolean
  }
  /** 本轮或最近一条含图用户消息的原始图片附件（供以图搜图工具使用）。 */
  userImages?: Array<{ data: string; mime: string }>
  /** Run-level cancellation signal (aborted only on explicit run/session cancel, not downstream HTTP SSE disconnect), matching battle-service.ts */
  requestSignal?: AbortSignal
  emitReasoning: (content: string, meta?: Record<string, unknown>) => void
  sendToolEvent: (payload: Record<string, unknown>) => void
  sendStreamEvent?: (payload: Record<string, unknown>) => void
}

/**
 * 工具处理结果
 */
export interface ToolHandlerTermination {
  code: 'research_plan_cancelled' | 'research_plan_expired' | 'research_plan_required'
  message: string
}

export interface ToolHandlerResult {
  toolCallId: string
  toolName: string
  message: {
    role: 'tool'
    tool_call_id: string | undefined
    name: string
    content: string
    imageEvidence?: ToolImageEvidence
  }
  followupMessages?: any[]
  /**
   * 非空时工具编排器立即结束当前回复，不再请求下一轮。
   * 用于深度研究计划审批的取消/过期/计划缺失终态。
   */
  termination?: ToolHandlerTermination
}

/**
 * 工具处理器接口 - 策略模式核心抽象
 */
export interface IToolHandler {
  readonly toolName: string
  readonly toolDefinition: ToolDefinition
  canHandle(toolName: string): boolean
  handle(
    toolCall: ToolCall,
    args: Record<string, unknown>,
    context: ToolCallContext
  ): Promise<ToolHandlerResult>
}

/**
 * OpenAI function calling 格式的工具定义
 */
export interface ToolDefinition {
  type: 'function'
  function: {
    name: string
    description: string
    parameters: {
      type: 'object'
      properties: Record<string, unknown>
      required?: string[]
    }
  }
}

/**
 * 工具处理器工厂参数
 */
export interface ResearchPlanApprovalGateInput {
  plan: unknown
  toolCallId: string
  revision: number
  context: ToolCallContext
}

export interface ResearchPlanApprovalGateResult {
  decision: 'approve' | 'adjust' | 'cancel' | 'expired'
  feedback?: string
  revision: number
}

export interface ResearchPlanApprovalGate {
  waitForDecision(input: ResearchPlanApprovalGateInput): Promise<ResearchPlanApprovalGateResult>
}

export interface DeepResearchPlanHandlerConfig {
  enabled: boolean
  approvalGate: ResearchPlanApprovalGate
  approvalTimeoutMs: number
  /** 当前修订轮数（0 为初版；调整一次后为 1） */
  resolveRevision?: () => number
}

/** 扩展安装工具配置：服务实例由容器注入，开关由系统设置决定。 */
export interface ExtensionInstallHandlerConfig {
  enabled: boolean
  service: ExtensionInstallServiceLike
}

export interface ToolHandlerFactoryParams {
  extensionInstall?: ExtensionInstallHandlerConfig | null
  webSearch?: WebSearchHandlerConfig | null
  python?: PythonHandlerConfig | null
  document?: DocumentHandlerConfig | null
  knowledgeBase?: KnowledgeBaseHandlerConfig | null
  urlReader?: UrlReaderHandlerConfig | null
  workspace?: WorkspaceHandlerConfig | null
  pdfExport?: PdfExportHandlerConfig | null
  deepResearchPlan?: DeepResearchPlanHandlerConfig | null
}

/**
 * PDF 导出处理器配置
 */
export interface PdfExportHandlerConfig {
  enabled: boolean
  maxMarkdownChars?: number
  browserExecutablePath?: string
  /** 测试/自定义渲染注入点；不传则使用真实 Chromium 渲染。 */
  renderPdf?: (
    markdown: string,
    outputPath: string,
    options?: {
      title?: string
      executablePath?: string
      imageSources?: Record<string, string>
    },
  ) => Promise<{ sizeBytes: number }>
  renderMarkdown?: (markdown: string, imageSources?: Record<string, string>) => string
  buildHtml?: (input: {
    title: string
    markdownHtml: string
    generatedAt?: string
  }) => string
}

/**
 * 搜索自动阅读复用的 URL 读取配置。
 * 与 url reader 工具同源，决定浏览器可用性、渲染等待与响应体上限。
 */
export interface WebSearchUrlReaderConfig {
  enableDeepseekFallback?: boolean
  deepseekApiKey?: string
  youtubeApiKey?: string
  supadataApiKey?: string
  supadataAllowAuto?: boolean
  enableJinaFallback?: boolean
  jinaApiKey?: string
  maxBodyBytes?: number
  enableBrowser?: boolean
  browserExecutablePath?: string
  renderWaitMs?: number
}

/**
 * Web 搜索处理器配置
 */
export interface WebSearchHandlerConfig {
  enabled: boolean
  /** 有序引擎列表：成员即启用集合，数组顺序即调度优先级。 */
  engines: string[]
  apiKeys: Partial<Record<string, string>>
  deepseekFetchEnabled?: boolean
  resultLimit: number
  domains: string[]
  endpoint?: string
  scope?: string
  includeSummary?: boolean
  includeRawContent?: boolean
  parallelMaxEngines?: number
  parallelMaxQueriesPerCall?: number
  parallelTimeoutMs?: number
  autoBilingualMode?: 'off' | 'conditional' | 'always'
  autoReadAfterSearch?: boolean
  autoReadTopK?: number
  autoReadParallelism?: number
  /** 单 URL 读取超时（既有含义不变）。 */
  autoReadTimeoutMs?: number
  autoReadMaxContentLength?: number
  /** 自动阅读整批总时限，默认 18s；与单 URL 超时分别存储。 */
  autoReadBatchTimeoutMs?: number
  /** 自动阅读继承的 url reader 配置；缺省时用读取器默认值。 */
  urlReader?: WebSearchUrlReaderConfig | null
  minSources?: number
  conflictEscalation?: 'off' | 'auto'
  localeRouting?: {
    zh?: string[]
    en?: string[]
    unknown?: string[]
  }
}

/**
 * Python 处理器配置
 */
export interface PythonHandlerConfig {
  enabled: boolean
  timeoutMs: number
  maxOutputChars: number
  maxSourceChars: number
}

/**
 * Workspace 工具配置
 */
export interface WorkspaceHandlerConfig {
  enabled: boolean
  listMaxEntries: number
  readMaxChars: number
  gitCloneTimeoutMs: number
}

/**
 * URL Reader 处理器配置
 */
export interface UrlReaderHandlerConfig {
  enabled: boolean
  enableDeepseekFallback?: boolean
  deepseekApiKey?: string
  youtubeApiKey?: string
  supadataApiKey?: string
  supadataAllowAuto?: boolean
  enableJinaFallback?: boolean
  jinaApiKey?: string
  timeout?: number
  maxContentLength?: number
  maxBodyBytes?: number
  enableBrowser?: boolean
  browserExecutablePath?: string
  renderWaitMs?: number
}

/**
 * 文档处理器配置
 */
export interface DocumentHandlerConfig {
  enabled: boolean
  sessionId: number
  ragService: unknown // 避免循环依赖，使用时再 cast
}

/**
 * 知识库处理器配置
 */
export interface KnowledgeBaseHandlerConfig {
  enabled: boolean
  knowledgeBaseIds: number[]
  ragService: unknown // 避免循环依赖，使用时再 cast
  enhancedRagService?: unknown // 避免循环依赖，使用时再 cast
  sectionService?: unknown // 避免循环依赖，使用时再 cast
}

/**
 * 搜索结果格式化函数
 */
export type FormatHitsForModel = (query: string, hits: WebSearchHit[]) => string
