/**
 * Agent 工具配置构建器
 * 从系统设置和环境变量构建工具配置
 */

import {
  parseBooleanSetting,
  parseDomainListSetting,
  parseNumberSetting,
  clampNumber,
} from '../utils/parsers';
import { BUILTIN_SKILL_SLUGS } from '../modules/skills/types';
import type { RequestedSkillsPayload } from '../modules/skills/types';
import {
  WEB_SEARCH_ENGINE_IDS,
  WEB_SEARCH_SCOPE_IDS,
  type WebSearchEngine,
} from '@aichat/shared/web-search-contract';
import { WEB_SEARCH_AUTO_READ_BATCH_TIMEOUT_MS } from '@aichat/shared';

/**
 * Web 搜索配置
 */
export type AgentWebSearchEngine = WebSearchEngine
export type AgentWebSearchBilingualMode = 'off' | 'conditional' | 'always'
export type AgentWebSearchConflictEscalation = 'off' | 'auto'

export interface AgentWebSearchLocaleRouting {
  zh?: AgentWebSearchEngine[]
  en?: AgentWebSearchEngine[]
  unknown?: AgentWebSearchEngine[]
}

export interface AgentWebSearchConfig {
  enabled: boolean;
  /** 有序启用引擎列表：成员 = 启用集合，数组顺序 = 并行调度与融合权重优先级。 */
  engines: AgentWebSearchEngine[];
  apiKeys: Partial<Record<AgentWebSearchEngine, string>>;
  resultLimit: number;
  domains: string[];
  endpoint?: string;
  scope?: string;
  includeSummary?: boolean;
  includeRawContent?: boolean;
  deepseekFetchEnabled?: boolean;
  parallelMaxEngines: number;
  parallelMaxQueriesPerCall: number;
  parallelTimeoutMs: number;
  autoBilingualMode: AgentWebSearchBilingualMode;
  autoReadAfterSearch?: boolean;
  autoReadTopK?: number;
  autoReadParallelism?: number;
  autoReadTimeoutMs?: number;
  autoReadMaxContentLength?: number;
  /** 自动阅读整批总时限，默认 18s；与单 URL 的 autoReadTimeoutMs 分别生效。 */
  autoReadBatchTimeoutMs?: number;
  minSources?: number;
  conflictEscalation?: AgentWebSearchConflictEscalation;
  localeRouting?: AgentWebSearchLocaleRouting;
}

/**
 * DeepSeek 以图搜图能力是否可用：仅当联网搜索已启用、启用了 deepseek 引擎且有 API Key 时可用。
 */
export const isDeepSeekReverseImageSearchAvailable = (
  config?: {
    enabled?: boolean
    engines?: string[]
    apiKeys?: Partial<Record<string, string>> | Record<string, string | undefined>
  } | null,
): boolean => {
  if (!config?.enabled) return false
  const hasEngine = (config.engines || []).some((engine) => engine.trim().toLowerCase() === 'deepseek')
  if (!hasEngine) return false
  return Boolean((config.apiKeys?.deepseek || '').trim())
}

/**
 * Python 工具配置
 */
export interface AgentPythonToolConfig {
  enabled: boolean;
  timeoutMs: number;
  maxOutputChars: number;
  maxSourceChars: number;
}

/**
 * URL Reader 配置
 */
export interface AgentUrlReaderConfig {
  enableDeepseekFallback?: boolean;
  deepseekApiKey?: string;
  youtubeApiKey?: string;
  supadataApiKey?: string;
  supadataAllowAuto?: boolean;
  enableJinaFallback?: boolean;
  jinaApiKey?: string;
  timeout: number;
  maxContentLength: number;
  maxBodyBytes: number;
  enableBrowser: boolean;
  browserExecutablePath?: string;
  renderWaitMs: number;
}

/**
 * Workspace 工具配置
 */
export interface AgentWorkspaceToolConfig {
  enabled: boolean;
  listMaxEntries: number;
  readMaxChars: number;
  gitCloneTimeoutMs: number;
}

const WEB_SEARCH_SCOPES = WEB_SEARCH_SCOPE_IDS;
const WEB_SEARCH_ENGINES: readonly AgentWebSearchEngine[] = WEB_SEARCH_ENGINE_IDS;

const parseEngineList = (
  raw: string | undefined | null,
  fallback: AgentWebSearchEngine[]
): AgentWebSearchEngine[] => {
  const parsed = parseDomainListSetting(raw)
    .map((item) => item.trim().toLowerCase())
    .filter((item): item is AgentWebSearchEngine =>
      WEB_SEARCH_ENGINES.includes(item as AgentWebSearchEngine)
    );
  if (parsed.length === 0) return [...fallback];
  return Array.from(new Set(parsed));
};

/**
 * 构建 Web 搜索配置
 */
export const buildAgentWebSearchConfig = (
  sysMap: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env
): AgentWebSearchConfig => {
  const enabled = parseBooleanSetting(
    sysMap.web_search_agent_enable ?? env.WEB_SEARCH_AGENT_ENABLE,
    false
  );

  const engines = parseEngineList(
    sysMap.web_search_enabled_engines ?? env.WEB_SEARCH_ENABLED_ENGINES,
    ['tavily']
  );

  const apiKeys: Partial<Record<AgentWebSearchEngine, string>> = {};
  for (const engine of WEB_SEARCH_ENGINES) {
    const envName = `WEB_SEARCH_API_KEY_${engine.toUpperCase()}` as keyof NodeJS.ProcessEnv;
    const configured = engine === 'deepseek'
      ? (sysMap.web_search_api_key_deepseek ?? env[envName] ?? '')
      : (sysMap[`web_search_api_key_${engine}`] || env[envName] || '');
    const value = configured.trim();
    if (value) {
      apiKeys[engine] = value;
    }
  }

  const resultLimit = clampNumber(
    parseNumberSetting(
      sysMap.web_search_result_limit ?? env.WEB_SEARCH_RESULT_LIMIT,
      { fallback: 4 }
    ),
    1,
    10
  );

  const sysDomains = parseDomainListSetting(sysMap.web_search_domain_filter);
  const envDomains = parseDomainListSetting(env.WEB_SEARCH_DOMAIN_FILTER);
  const domains = sysDomains.length > 0 ? sysDomains : envDomains;

  const endpoint = sysMap.web_search_endpoint || env.WEB_SEARCH_ENDPOINT;

  const scopeRaw = (sysMap.web_search_scope || env.WEB_SEARCH_SCOPE || '').trim().toLowerCase();
  const scope = WEB_SEARCH_SCOPES.includes(scopeRaw as typeof WEB_SEARCH_SCOPES[number])
    ? scopeRaw
    : undefined;

  const includeSummary = parseBooleanSetting(
    sysMap.web_search_include_summary ?? env.WEB_SEARCH_INCLUDE_SUMMARY,
    false
  );

  const includeRawContent = parseBooleanSetting(
    sysMap.web_search_include_raw ?? env.WEB_SEARCH_INCLUDE_RAW,
    false
  );

  const parallelMaxEngines = clampNumber(
    parseNumberSetting(
      sysMap.web_search_parallel_max_engines ?? env.WEB_SEARCH_PARALLEL_MAX_ENGINES,
      { fallback: 3 }
    ),
    1,
    WEB_SEARCH_ENGINE_IDS.length
  );

  const parallelMaxQueriesPerCall = clampNumber(
    parseNumberSetting(
      sysMap.web_search_parallel_max_queries_per_call ?? env.WEB_SEARCH_PARALLEL_MAX_QUERIES_PER_CALL,
      { fallback: 2 }
    ),
    1,
    3
  );

  const parallelTimeoutMs = clampNumber(
    parseNumberSetting(
      sysMap.web_search_parallel_timeout_ms ?? env.WEB_SEARCH_PARALLEL_TIMEOUT_MS,
      { fallback: 12000 }
    ),
    1000,
    120000
  );

  const rawBilingualMode = (
    sysMap.web_search_auto_bilingual_mode ??
    env.WEB_SEARCH_AUTO_BILINGUAL_MODE ??
    'conditional'
  )
    .trim()
    .toLowerCase();
  const autoBilingualMode: AgentWebSearchBilingualMode =
    rawBilingualMode === 'always' || rawBilingualMode === 'off'
      ? rawBilingualMode
      : 'conditional';

  const autoReadAfterSearch = parseBooleanSetting(
    sysMap.web_search_auto_read ?? env.WEB_SEARCH_AUTO_READ,
    true
  );

  const autoReadTopK = clampNumber(
    parseNumberSetting(
      sysMap.web_search_auto_read_top_k ?? env.WEB_SEARCH_AUTO_READ_TOP_K,
      { fallback: 2 }
    ),
    0,
    3
  );

  const autoReadParallelism = clampNumber(
    parseNumberSetting(
      sysMap.web_search_auto_read_parallelism ?? env.WEB_SEARCH_AUTO_READ_PARALLELISM,
      { fallback: 2 }
    ),
    1,
    4
  );

  const autoReadTimeoutMs = clampNumber(
    parseNumberSetting(
      sysMap.web_search_auto_read_timeout_ms ?? env.WEB_SEARCH_AUTO_READ_TIMEOUT_MS,
      { fallback: 18000 }
    ),
    3000,
    120000
  );

  const autoReadMaxContentLength = clampNumber(
    parseNumberSetting(
      sysMap.web_search_auto_read_max_content_length ?? env.WEB_SEARCH_AUTO_READ_MAX_CONTENT_LENGTH,
      { fallback: 24000 }
    ),
    2000,
    300000
  );

  // 自动阅读的批次总时限：覆盖排队、替补与全部 URL，独立于单 URL 的 autoReadTimeoutMs
  const autoReadBatchTimeoutMs = clampNumber(
    parseNumberSetting(
      sysMap.web_search_auto_read_batch_timeout_ms ?? env.WEB_SEARCH_AUTO_READ_BATCH_TIMEOUT_MS,
      { fallback: WEB_SEARCH_AUTO_READ_BATCH_TIMEOUT_MS.fallback }
    ),
    WEB_SEARCH_AUTO_READ_BATCH_TIMEOUT_MS.min,
    WEB_SEARCH_AUTO_READ_BATCH_TIMEOUT_MS.max
  );

  return {
    enabled,
    engines,
    apiKeys,
    resultLimit,
    domains,
    endpoint,
    scope,
    includeSummary,
    includeRawContent,
    deepseekFetchEnabled: parseBooleanSetting(sysMap.web_search_deepseek_fetch_enable ?? env.WEB_SEARCH_DEEPSEEK_FETCH_ENABLE, false),
    parallelMaxEngines,
    parallelMaxQueriesPerCall,
    parallelTimeoutMs,
    autoBilingualMode,
    autoReadAfterSearch,
    autoReadTopK,
    autoReadParallelism,
    autoReadTimeoutMs,
    autoReadMaxContentLength,
    autoReadBatchTimeoutMs,
    conflictEscalation: 'auto',
  };
};

/**
 * 构建 Python 工具配置
 */
export const buildAgentPythonToolConfig = (
  _sysMap: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env
): AgentPythonToolConfig => {
  // BREAKING: python_tool_* 旧配置不再作为聊天侧执行控制项；
  // Python 执行统一走 workspace 沙箱。
  const enabled = true;

  const timeoutMs = clampNumber(
    parseNumberSetting(
      env.WORKSPACE_RUN_TIMEOUT_MS,
      { fallback: 120000 }
    ),
    1000,
    10 * 60 * 1000
  );

  const maxOutputChars = clampNumber(
    parseNumberSetting(
      env.WORKSPACE_READ_MAX_CHARS,
      { fallback: 120000 }
    ),
    256,
    2_000_000
  );

  const maxSourceChars = clampNumber(
    parseNumberSetting(
      env.WORKSPACE_READ_MAX_CHARS,
      { fallback: 120000 }
    ),
    256,
    2_000_000
  );

  return {
    enabled,
    timeoutMs,
    maxOutputChars,
    maxSourceChars,
  };
};

/**
 * 构建 URL Reader 配置
 */
export const buildAgentUrlReaderConfig = (
  sysMap: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env
): AgentUrlReaderConfig => {
  const timeout = clampNumber(
    parseNumberSetting(
      sysMap.url_reader_timeout ?? env.URL_READER_TIMEOUT,
      { fallback: 30000 }
    ),
    5000,
    120000
  );

  const maxContentLength = clampNumber(
    parseNumberSetting(
      sysMap.url_reader_max_content_length ?? env.URL_READER_MAX_CONTENT_LENGTH,
      { fallback: 100000 }
    ),
    10000,
    500000
  );

  const maxBodyBytes = clampNumber(
    parseNumberSetting(
      sysMap.url_reader_max_body_bytes ?? env.URL_READER_MAX_BODY_BYTES,
      { fallback: 8 * 1024 * 1024 }
    ),
    1024 * 1024,
    64 * 1024 * 1024
  );

  const enableBrowser = parseBooleanSetting(
    sysMap.url_reader_browser_enable ?? env.URL_READER_BROWSER_ENABLE,
    true,
  );

  const renderWaitMs = clampNumber(
    parseNumberSetting(
      sysMap.url_reader_render_wait_ms ?? env.URL_READER_RENDER_WAIT_MS,
      { fallback: 1200 }
    ),
    0,
    8000
  );

  const browserExecutablePath =
    sysMap.url_reader_browser_executable_path ??
    env.URL_READER_BROWSER_EXECUTABLE_PATH ??
    undefined;

  return {
    timeout,
    maxContentLength,
    maxBodyBytes,
    enableBrowser,
    browserExecutablePath,
    renderWaitMs,
    enableDeepseekFallback: parseBooleanSetting(sysMap.web_search_deepseek_fetch_enable ?? env.WEB_SEARCH_DEEPSEEK_FETCH_ENABLE, false),
    deepseekApiKey: (sysMap.web_search_api_key_deepseek ?? env.WEB_SEARCH_API_KEY_DEEPSEEK ?? '').trim() || undefined,
    youtubeApiKey: (sysMap.url_reader_youtube_api_key ?? env.URL_READER_YOUTUBE_API_KEY ?? env.YOUTUBE_API_KEY ?? '').trim() || undefined,
    supadataApiKey: (sysMap.url_reader_supadata_api_key ?? env.URL_READER_SUPADATA_API_KEY ?? env.SUPADATA_API_KEY ?? '').trim() || undefined,
    supadataAllowAuto: parseBooleanSetting(
      sysMap.url_reader_supadata_allow_auto ?? env.URL_READER_SUPADATA_ALLOW_AUTO,
      false,
    ),
    enableJinaFallback: parseBooleanSetting(
      sysMap.url_reader_jina_fallback_enable ?? env.URL_READER_JINA_FALLBACK_ENABLE,
      false,
    ),
    jinaApiKey: (sysMap.url_reader_jina_api_key ?? env.URL_READER_JINA_API_KEY ?? env.JINA_API_KEY ?? '').trim() || undefined,
  };
};

/**
 * 构建 Workspace 工具配置
 */
export const buildAgentWorkspaceToolConfig = (
  sysMap: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): AgentWorkspaceToolConfig => {
  const enabled = parseBooleanSetting(
    sysMap.workspace_tool_enable ?? env.WORKSPACE_TOOL_ENABLE,
    true,
  );

  const listMaxEntries = clampNumber(
    parseNumberSetting(
      env.WORKSPACE_LIST_MAX_ENTRIES,
      { fallback: 500 },
    ),
    10,
    5000,
  );

  const readMaxChars = clampNumber(
    parseNumberSetting(
      env.WORKSPACE_READ_MAX_CHARS,
      { fallback: 120000 },
    ),
    1024,
    2_000_000,
  );

  const gitCloneTimeoutMs = clampNumber(
    parseNumberSetting(
      env.WORKSPACE_GIT_CLONE_TIMEOUT_MS,
      { fallback: 120000 },
    ),
    5000,
    10 * 60_000,
  );

  return {
    enabled,
    listMaxEntries,
    readMaxChars,
    gitCloneTimeoutMs,
  };
};

/** 扩展安装工具开关：系统设置优先，其次环境变量，默认开启。 */
export function isExtensionInstallToolEnabled(
  sysMap: Record<string, string>,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const configured = sysMap.extension_install_tool_enable ?? env.EXTENSION_INSTALL_TOOL_ENABLE
  if (configured === undefined) return true
  return String(configured).trim().toLowerCase() !== 'false'
}

/**
 * 判断消息里是否出现可安装的扩展来源（GitHub 仓库链接或 owner/repo@ref 简写）。
 * 只做激活信号，真正的识别交给 install_extension 工具。
 */
export function detectExtensionSourceInMessage(content: string): boolean {
  const text = (content || '').trim()
  if (!text) return false
  if (/https?:\/\/(www\.)?github\.com\//i.test(text)) return true
  if (/https?:\/\/raw\.githubusercontent\.com\//i.test(text)) return true
  // 与 install_extension 的参数契约一致：owner/repo@ref[:subdir] 简写同样算安装意图
  return /[A-Za-z0-9][A-Za-z0-9_.-]*\/[A-Za-z0-9][A-Za-z0-9_.-]*@[A-Za-z0-9][A-Za-z0-9_./-]*/.test(text)
}

export interface AgentToolFlags {
  webSearchSkillRequested: boolean
  pythonSkillRequested: boolean
  urlReaderSkillRequested: boolean
  knowledgeBaseSkillRequested: boolean
  deepResearchSkillRequested: boolean
  webSearchEnginesWithKeys: string[]
  agentWebSearchActive: boolean
  pythonToolActive: boolean
  workspaceToolsActive: boolean
  urlReaderActive: boolean
  documentToolsActive: boolean
  pdfExportActive: boolean
  knowledgeBaseToolsActive: boolean
  dynamicSkillRequestedRaw: boolean
  dynamicSkillRuntimeEnabled: boolean
  dynamicSkillRequested: boolean
  extensionInstallActive: boolean
  agentToolsActive: boolean
}

export interface AgentToolFlagsInput {
  sysMap: Record<string, string>
  requestedSkills: RequestedSkillsPayload
  hasKnowledgeBases: boolean
  webSearchConfig: AgentWebSearchConfig
  pythonToolConfig: AgentPythonToolConfig
  workspaceToolConfig: AgentWorkspaceToolConfig
  urlReaderConfig: AgentUrlReaderConfig
  /** 用户消息里出现了 GitHub 仓库链接（扩展安装意图信号） */
  extensionSourceDetected?: boolean
  /** 系统设置是否允许模型自助安装扩展 */
  extensionInstallEnabled?: boolean
}

/**
 * 计算当前请求的工具流标志（从 chat-stream-use-case 抽取，供决策与请求前预判共用）
 */
export function computeAgentToolFlags(input: AgentToolFlagsInput): AgentToolFlags {
  const { sysMap, requestedSkills, hasKnowledgeBases } = input
  const deepResearchSkillRequested = requestedSkills.builtin.includes(BUILTIN_SKILL_SLUGS.DEEP_RESEARCH)
  const webSearchSkillRequested =
    requestedSkills.builtin.includes(BUILTIN_SKILL_SLUGS.WEB_SEARCH) || deepResearchSkillRequested
  const pythonSkillRequested = requestedSkills.builtin.includes(BUILTIN_SKILL_SLUGS.PYTHON_RUNNER)
  const urlReaderSkillRequested =
    requestedSkills.builtin.includes(BUILTIN_SKILL_SLUGS.URL_READER) || webSearchSkillRequested
  const knowledgeBaseSkillRequested =
    requestedSkills.builtin.includes(BUILTIN_SKILL_SLUGS.KNOWLEDGE_BASE_SEARCH) || hasKnowledgeBases
  const webSearchEnginesWithKeys = (input.webSearchConfig.engines || []).filter((engine) =>
    Boolean(input.webSearchConfig.apiKeys?.[engine]),
  )
  const agentWebSearchActive =
    webSearchSkillRequested && input.webSearchConfig.enabled && webSearchEnginesWithKeys.length > 0
  const pdfExportActive = deepResearchSkillRequested
  const pythonToolActive = pythonSkillRequested && input.pythonToolConfig.enabled
  const workspaceToolsActive = pythonToolActive && input.workspaceToolConfig.enabled
  const urlReaderActive = urlReaderSkillRequested
  // 会话文档工具已废弃（改为 workspace 直接文件访问），保留仅用于兼容
  const documentToolsActive = false
  const knowledgeBaseToolsActive = knowledgeBaseSkillRequested && hasKnowledgeBases
  const dynamicSkillRequestedRaw = requestedSkills.enabled.length > 0
  const dynamicSkillRuntimeEnabled =
    (sysMap.chat_dynamic_skill_runtime_enabled ||
      process.env.CHAT_DYNAMIC_SKILL_RUNTIME_ENABLED ||
      'false')
      .toString()
      .toLowerCase() === 'true'
  const dynamicSkillRequested = dynamicSkillRequestedRaw && dynamicSkillRuntimeEnabled
  // 扩展安装工具：默认随设置开启，但只有消息里出现仓库链接时才激活，
  // 避免普通聊天被打进工具循环（额外工具 schema 与多轮开销）
  const extensionInstallActive = Boolean(
    input.extensionInstallEnabled !== false && input.extensionSourceDetected,
  )
  const agentToolsActive =
    agentWebSearchActive ||
    pythonToolActive ||
    workspaceToolsActive ||
    urlReaderActive ||
    documentToolsActive ||
    knowledgeBaseToolsActive ||
    pdfExportActive ||
    dynamicSkillRequested ||
    extensionInstallActive
  return {
    webSearchSkillRequested,
    pythonSkillRequested,
    urlReaderSkillRequested,
    knowledgeBaseSkillRequested,
    deepResearchSkillRequested,
    webSearchEnginesWithKeys,
    agentWebSearchActive,
    pythonToolActive,
    workspaceToolsActive,
    urlReaderActive,
    documentToolsActive,
    knowledgeBaseToolsActive,
    pdfExportActive,
    dynamicSkillRequestedRaw,
    dynamicSkillRuntimeEnabled,
    dynamicSkillRequested,
    extensionInstallActive,
    agentToolsActive,
  }
}
