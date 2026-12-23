import type { PrismaClient, Prisma } from '@prisma/client'
import { SUPPORTED_PROVIDERS } from '../../utils/providers'
import { parseBooleanSetting } from '../../utils/parsers'
import { prisma as defaultPrisma } from '../../db'
import {
  getQuotaPolicy as defaultGetQuotaPolicy,
  getBattlePolicy as defaultGetBattlePolicy,
  invalidateQuotaPolicyCache as defaultInvalidateQuotaPolicyCache,
  invalidateBattlePolicyCache as defaultInvalidateBattlePolicyCache,
  invalidateReasoningMaxOutputTokensDefaultCache as defaultInvalidateReasoningMaxOutputTokensDefaultCache,
  invalidateMcpGlobalEnabledCache as defaultInvalidateMcpGlobalEnabledCache,
} from './legacy-utils'
import { invalidateSiteBaseUrlCache as defaultInvalidateSiteBaseUrlCache } from './system-settings-service'
import { invalidateCompletionLimitCache as defaultInvalidateCompletionLimitCache } from '../context/legacy-utils'
import { invalidateTaskTraceConfig as defaultInvalidateTaskTraceConfig } from '../task-trace/legacy-utils'
import { syncSharedAnonymousQuota as defaultSyncSharedAnonymousQuota } from '../quota/legacy-utils'
import {
  replaceProfileImage as defaultReplaceProfileImage,
  resolveProfileImageUrl,
  resolveConfiguredProfileImageBaseUrl,
} from '../../utils/profile-images'
import type { Actor } from '../../types'
import { resolveStreamConfig } from '../stream/stream-config-resolver'
import { CHAT_IMAGE_DEFAULT_RETENTION_DAYS } from '../../config/storage'
import { invalidateModelAccessDefaultsCache as defaultInvalidateModelAccessDefaultsCache } from '../../utils/model-access-policy'
import type { SecretVaultService } from '../secret-vault'
import { hasDeepseekSearchKey, saveDeepseekSearchKey } from './deepseek-search-credentials'
import { hasUrlReaderCredential, saveUrlReaderCredential } from './url-reader-credentials'
import { normalizeWebSearchEngines, WEB_SEARCH_ENGINE_IDS } from '@aichat/shared/web-search-contract'
import {
  BRAND_THEME_STORAGE_KEYS,
  normalizeBrandHex,
  SYSTEM_SETTINGS_FIELD_MAP,
  WEB_SEARCH_AUTO_READ_BATCH_TIMEOUT_MS,
  type BrandThemeStorageKey,
} from '@aichat/shared'

export type PublicBranding = {
  brand_text: string
} & Record<BrandThemeStorageKey, string>

export type SetupState = 'required' | 'skipped' | 'completed'

export interface SetupStatusDiagnostics {
  hasEnabledSystemConnection: boolean
  enabledSystemConnections: number
  totalSystemConnections: number
  hasChatModels: boolean
  chatModels: number
  totalModels: number
  securityWarnings: {
    jwtSecretUnsafe: boolean
    encryptionKeyUnsafe: boolean
  }
}

export class SettingsServiceError extends Error {
  statusCode: number

  constructor(message: string, statusCode = 400) {
    super(message)
    this.name = 'SettingsServiceError'
    this.statusCode = statusCode
  }
}

export interface SettingsServiceDeps {
  prisma?: PrismaClient
  secretVault?: SecretVaultService
  getQuotaPolicy?: typeof defaultGetQuotaPolicy
  getBattlePolicy?: typeof defaultGetBattlePolicy
  invalidateQuotaPolicyCache?: typeof defaultInvalidateQuotaPolicyCache
  invalidateBattlePolicyCache?: typeof defaultInvalidateBattlePolicyCache
  invalidateReasoningMaxOutputTokensDefaultCache?: typeof defaultInvalidateReasoningMaxOutputTokensDefaultCache
  invalidateCompletionLimitCache?: typeof defaultInvalidateCompletionLimitCache
  invalidateSiteBaseUrlCache?: typeof defaultInvalidateSiteBaseUrlCache
  invalidateMcpGlobalEnabledCache?: typeof defaultInvalidateMcpGlobalEnabledCache
  invalidateTaskTraceConfig?: typeof defaultInvalidateTaskTraceConfig
  syncSharedAnonymousQuota?: typeof defaultSyncSharedAnonymousQuota
  replaceProfileImage?: typeof defaultReplaceProfileImage
  invalidateModelAccessDefaultsCache?: typeof defaultInvalidateModelAccessDefaultsCache
  now?: () => Date
}

const BRANDING_CACHE_TTL_MS = 30_000
const WEB_SEARCH_ENGINES = WEB_SEARCH_ENGINE_IDS

const emptyBrandTheme = (): Record<BrandThemeStorageKey, string> =>
  Object.fromEntries(BRAND_THEME_STORAGE_KEYS.map((key) => [key, ''])) as Record<
    BrandThemeStorageKey,
    string
  >

export class SettingsService {
  private prisma: PrismaClient
  private secretVault?: SecretVaultService
  private getQuotaPolicy: typeof defaultGetQuotaPolicy
  private getBattlePolicy: typeof defaultGetBattlePolicy
  private invalidateQuotaPolicyCache: typeof defaultInvalidateQuotaPolicyCache
  private invalidateBattlePolicyCache: typeof defaultInvalidateBattlePolicyCache
  private invalidateReasoningMaxOutputTokensDefaultCache: typeof defaultInvalidateReasoningMaxOutputTokensDefaultCache
  private invalidateCompletionLimitCache: typeof defaultInvalidateCompletionLimitCache
  private invalidateSiteBaseUrlCache: typeof defaultInvalidateSiteBaseUrlCache
  private invalidateMcpGlobalEnabledCache: typeof defaultInvalidateMcpGlobalEnabledCache
  private invalidateTaskTraceConfig: typeof defaultInvalidateTaskTraceConfig
  private syncSharedAnonymousQuota: typeof defaultSyncSharedAnonymousQuota
  private replaceProfileImage: typeof defaultReplaceProfileImage
  private invalidateModelAccessDefaultsCache: typeof defaultInvalidateModelAccessDefaultsCache
  private now: () => Date
  private cachedPublicBranding: { value: PublicBranding; expiresAt: number } | null = null

  constructor(deps: SettingsServiceDeps = {}) {
    this.prisma = deps.prisma ?? defaultPrisma
    this.secretVault = deps.secretVault
    this.getQuotaPolicy = deps.getQuotaPolicy ?? defaultGetQuotaPolicy
    this.getBattlePolicy = deps.getBattlePolicy ?? defaultGetBattlePolicy
    this.invalidateQuotaPolicyCache = deps.invalidateQuotaPolicyCache ?? defaultInvalidateQuotaPolicyCache
    this.invalidateBattlePolicyCache = deps.invalidateBattlePolicyCache ?? defaultInvalidateBattlePolicyCache
    this.invalidateReasoningMaxOutputTokensDefaultCache =
      deps.invalidateReasoningMaxOutputTokensDefaultCache ?? defaultInvalidateReasoningMaxOutputTokensDefaultCache
    this.invalidateCompletionLimitCache =
      deps.invalidateCompletionLimitCache ?? defaultInvalidateCompletionLimitCache
    this.invalidateSiteBaseUrlCache =
      deps.invalidateSiteBaseUrlCache ?? defaultInvalidateSiteBaseUrlCache
    this.invalidateMcpGlobalEnabledCache =
      deps.invalidateMcpGlobalEnabledCache ?? defaultInvalidateMcpGlobalEnabledCache
    this.invalidateTaskTraceConfig = deps.invalidateTaskTraceConfig ?? defaultInvalidateTaskTraceConfig
    this.syncSharedAnonymousQuota = deps.syncSharedAnonymousQuota ?? defaultSyncSharedAnonymousQuota
    this.replaceProfileImage = deps.replaceProfileImage ?? defaultReplaceProfileImage
    this.invalidateModelAccessDefaultsCache = deps.invalidateModelAccessDefaultsCache ?? defaultInvalidateModelAccessDefaultsCache
    this.now = deps.now ?? (() => new Date())
  }

  async getPublicBranding(): Promise<PublicBranding> {
    const now = Date.now()
    if (this.cachedPublicBranding && this.cachedPublicBranding.expiresAt > now) {
      return this.cachedPublicBranding.value
    }
    const keys = ['brand_text', ...BRAND_THEME_STORAGE_KEYS]
    const rows = await this.prisma.systemSetting.findMany({
      where: { key: { in: [...keys] } },
      select: { key: true, value: true },
    })
    const map = new Map(rows.map((row) => [row.key, row.value]))
    const brand_text = (map.get('brand_text') || '').trim() || 'AIChat'
    const theme = emptyBrandTheme()
    for (const key of BRAND_THEME_STORAGE_KEYS) {
      theme[key] = (map.get(key) || '').trim()
    }
    const value: PublicBranding = { brand_text, ...theme }
    this.cachedPublicBranding = { value, expiresAt: now + BRANDING_CACHE_TTL_MS }
    return value
  }

  async getBrandingText() {
    const branding = await this.getPublicBranding()
    return branding.brand_text
  }

  invalidateBrandingCache() {
    this.cachedPublicBranding = null
  }

  private parseSetupState(value: unknown): SetupState | null {
    if (value === 'required' || value === 'skipped' || value === 'completed') {
      return value
    }
    return null
  }

  private readEnvFlag(value: unknown): boolean {
    const normalized = String(value ?? '').trim().toLowerCase()
    return normalized === 'true' || normalized === '1' || normalized === 'yes' || normalized === 'y'
  }

  private async computeSetupDiagnostics(): Promise<SetupStatusDiagnostics> {
    const connections = await this.prisma.connectionGroup.findMany({
      where: { ownerUserId: null, provider: { in: [...SUPPORTED_PROVIDERS] } },
      select: { id: true, enable: true },
    })
    const enabledConnectionIds = connections.filter((c) => c.enable).map((c) => c.id)
    const totalSystemConnections = connections.length
    const enabledSystemConnections = enabledConnectionIds.length

    const totalModels = enabledConnectionIds.length
      ? await this.prisma.modelCatalog.count({
          where: { connectionGroupId: { in: enabledConnectionIds } },
        })
      : 0

    const chatModels = enabledConnectionIds.length
      ? await this.prisma.modelCatalog.count({
          where: {
            connectionGroupId: { in: enabledConnectionIds },
            modelType: { in: ['chat', 'both'] },
          },
        })
      : 0

    const jwtSecret = process.env.JWT_SECRET
    const encryptionKey = process.env.ENCRYPTION_KEY
    const jwtSecretUnsafe =
      !jwtSecret ||
      jwtSecret === 'fallback-secret-key' ||
      jwtSecret === 'aichat-super-secret-jwt-key-2025-production-change-me'
    const encryptionKeyUnsafe = !encryptionKey || encryptionKey === 'aichat-encryption-key-2025'

    return {
      hasEnabledSystemConnection: enabledSystemConnections > 0,
      enabledSystemConnections,
      totalSystemConnections,
      hasChatModels: chatModels > 0,
      chatModels,
      totalModels,
      securityWarnings: {
        jwtSecretUnsafe,
        encryptionKeyUnsafe,
      },
    }
  }

  async getSetupStatus(actor?: Actor | null): Promise<{
    setupState: SetupState
    storedState: SetupState | null
    forcedByEnv: boolean
    canComplete: boolean
    diagnostics: SetupStatusDiagnostics
    isAdmin: boolean
  }> {
    const isAdmin = Boolean(actor && actor.type === 'user' && actor.role === 'ADMIN')
    const record = await this.prisma.systemSetting.findUnique({
      where: { key: 'setup_state' },
      select: { value: true },
    })
    const storedState = this.parseSetupState(record?.value)

    const forcedByEnv = this.readEnvFlag(process.env.DB_INIT_ON_START) || this.readEnvFlag(process.env.FORCE_SETUP_WIZARD)

    const diagnostics = await this.computeSetupDiagnostics()
    const canComplete = diagnostics.hasEnabledSystemConnection && diagnostics.hasChatModels

    const setupState: SetupState = (() => {
      if (storedState) return storedState
      if (forcedByEnv) return 'required'
      return canComplete ? 'completed' : 'required'
    })()

    return {
      setupState,
      storedState,
      forcedByEnv,
      canComplete,
      diagnostics,
      isAdmin,
    }
  }

  async setSetupState(state: SetupState): Promise<void> {
    if (state !== 'required' && state !== 'skipped' && state !== 'completed') {
      throw new SettingsServiceError('Invalid setup state', 400)
    }

    const nowIso = this.now().toISOString()
    const upsert = (key: string, value: string) =>
      this.prisma.systemSetting.upsert({
        where: { key },
        update: { value },
        create: { key, value },
      })

    const updates: Array<ReturnType<typeof upsert>> = [upsert('setup_state', state)]
    if (state === 'required') updates.push(upsert('setup_required_at', nowIso))
    if (state === 'skipped') updates.push(upsert('setup_skipped_at', nowIso))
    if (state === 'completed') updates.push(upsert('setup_completed_at', nowIso))
    await Promise.all(updates)
  }

  async getSystemSettings(actor: Actor) {
    const isAdmin = actor.type === 'user' && actor.role === 'ADMIN'
    const rows = await this.prisma.systemSetting.findMany()
    const map = new Map(rows.map((row) => [row.key, row.value]))
    const read = (key: string, fallback = '') => map.get(key) ?? fallback
    const quotaPolicy = await this.getQuotaPolicy()
    const battlePolicy = await this.getBattlePolicy()
    const parseAccessDefault = (value: unknown, fallback: 'allow' | 'deny'): 'allow' | 'deny' => {
      if (value === 'allow') return 'allow'
      if (value === 'deny') return 'deny'
      return fallback
    }

    const settingsObj = Object.fromEntries(map.entries())
    const runtime = resolveStreamConfig({ sysMap: settingsObj })
    const webSearchEnabledEngines = normalizeWebSearchEngines(
      settingsObj.web_search_enabled_engines ?? process.env.WEB_SEARCH_ENABLED_ENGINES,
      ['tavily'],
    )
    const webSearchHasApiKeyTavily = Boolean(
      settingsObj.web_search_api_key_tavily || process.env.WEB_SEARCH_API_KEY_TAVILY || '',
    )
    const webSearchHasApiKeyBrave = Boolean(
      settingsObj.web_search_api_key_brave || process.env.WEB_SEARCH_API_KEY_BRAVE || '',
    )
    const webSearchHasApiKeyMetaso = Boolean(
      settingsObj.web_search_api_key_metaso || process.env.WEB_SEARCH_API_KEY_METASO || '',
    )
    const webSearchHasApiKeyExa = Boolean(
      settingsObj.web_search_api_key_exa || process.env.WEB_SEARCH_API_KEY_EXA || '',
    )
    const webSearchHasApiKeyDeepseek = await hasDeepseekSearchKey(settingsObj, this.secretVault)
    const webSearchHasApiKey =
      webSearchHasApiKeyTavily || webSearchHasApiKeyBrave || webSearchHasApiKeyMetaso || webSearchHasApiKeyExa || webSearchHasApiKeyDeepseek
    const urlReaderHasYoutubeApiKey = await hasUrlReaderCredential('youtube', settingsObj, this.secretVault)
    const urlReaderHasSupadataApiKey = await hasUrlReaderCredential('supadata', settingsObj, this.secretVault)
    const urlReaderHasJinaApiKey = await hasUrlReaderCredential('jina', settingsObj, this.secretVault)
    const webSearchAutoBilingualMode = this.parseWebSearchBilingualMode(
      settingsObj.web_search_auto_bilingual_mode ?? process.env.WEB_SEARCH_AUTO_BILINGUAL_MODE,
    )

    const formatted = {
      brand_text: read('brand_text', process.env.BRAND_TEXT || 'AIChat'),
      brand_primary: read('brand_primary', ''),
      brand_primary_foreground: read('brand_primary_foreground', ''),
      brand_background: read('brand_background', ''),
      brand_surface: read('brand_surface', ''),
      brand_foreground: read('brand_foreground', ''),
      brand_muted_foreground: read('brand_muted_foreground', ''),
      registration_enabled: (read('registration_enabled', process.env.REGISTRATION_ENABLED || 'true') || 'true') === 'true',
      sse_heartbeat_interval_ms: runtime.heartbeatIntervalMs,
      provider_timeout_ms: runtime.providerTimeoutMs,
      provider_initial_grace_ms: runtime.providerInitialGraceMs,
      provider_reasoning_idle_ms: runtime.providerReasoningIdleMs,
      reasoning_keepalive_interval_ms: runtime.reasoningKeepaliveIntervalMs,
      stream_delta_flush_interval_ms: runtime.streamDeltaFlushIntervalMs,
      stream_reasoning_flush_interval_ms: runtime.streamReasoningFlushIntervalMs,
      stream_keepalive_interval_ms: runtime.streamKeepaliveIntervalMs,
      usage_emit: runtime.usageEmit,
      usage_provider_only: runtime.usageProviderOnly,
      chat_system_prompt: settingsObj.chat_system_prompt || process.env.CHAT_SYSTEM_PROMPT || '',
      context_compression_enabled: this.parseBoolean(settingsObj.context_compression_enabled, process.env.CONTEXT_COMPRESSION_ENABLED || 'true'),
      context_compression_threshold_ratio: Math.max(
        0.2,
        Math.min(
          0.9,
          this.parseFloat(
            settingsObj.context_compression_threshold_ratio,
            Number.parseFloat(process.env.CONTEXT_COMPRESSION_THRESHOLD_RATIO || '0.5'),
          ),
        ),
      ),
      context_compression_tail_messages: this.parseIntInRange(
        settingsObj.context_compression_tail_messages,
        process.env.CONTEXT_COMPRESSION_TAIL_MESSAGES || '12',
        4,
        50,
        12,
      ),
      reasoning_enabled: runtime.reasoningEnabled,
      reasoning_save_to_db: runtime.reasoningSaveToDb,
      reasoning_tags_mode: settingsObj.reasoning_tags_mode || process.env.REASONING_TAGS_MODE || 'default',
      reasoning_custom_tags: settingsObj.reasoning_custom_tags || process.env.REASONING_CUSTOM_TAGS || '',
      stream_delta_chunk_size: runtime.streamDeltaChunkSize,
      openai_reasoning_effort: settingsObj.openai_reasoning_effort || process.env.OPENAI_REASONING_EFFORT || 'unset',
      reasoning_max_output_tokens_default: Number(
        read('reasoning_max_output_tokens_default', process.env.REASONING_MAX_OUTPUT_TOKENS_DEFAULT || '0'),
      ),
      chat_image_retention_days: Number(read('chat_image_retention_days', String(CHAT_IMAGE_DEFAULT_RETENTION_DAYS))),
      site_base_url: read('site_base_url', process.env.SITE_BASE_URL || ''),
      anonymous_retention_days: quotaPolicy.anonymousRetentionDays,
      anonymous_daily_quota: quotaPolicy.anonymousDailyQuota,
      default_user_daily_quota: quotaPolicy.defaultUserDailyQuota,
      battle_allow_anonymous: battlePolicy.allowAnonymous,
      battle_allow_users: battlePolicy.allowUsers,
      battle_anonymous_daily_quota: battlePolicy.anonymousDailyQuota,
      battle_user_daily_quota: battlePolicy.userDailyQuota,
      battle_retention_days: this.parseIntInRange(settingsObj.battle_retention_days, process.env.BATTLE_RETENTION_DAYS, 0, 3650, 15),
      web_search_agent_enable: this.parseBoolean(settingsObj.web_search_agent_enable, process.env.WEB_SEARCH_AGENT_ENABLE || 'false'),
      web_search_enabled_engines: webSearchEnabledEngines,
      web_search_result_limit: this.parseIntInRange(settingsObj.web_search_result_limit, process.env.WEB_SEARCH_RESULT_LIMIT, 1, 10, 4),
      web_search_domain_filter: this.parseDomainFilter(settingsObj.web_search_domain_filter),
      web_search_has_api_key_tavily: webSearchHasApiKeyTavily,
      web_search_has_api_key_brave: webSearchHasApiKeyBrave,
      web_search_has_api_key_metaso: webSearchHasApiKeyMetaso,
      web_search_has_api_key_exa: webSearchHasApiKeyExa,
      web_search_has_api_key_deepseek: webSearchHasApiKeyDeepseek,
      web_search_deepseek_fetch_enable: this.parseBoolean(settingsObj.web_search_deepseek_fetch_enable, process.env.WEB_SEARCH_DEEPSEEK_FETCH_ENABLE || 'false'),
      url_reader_has_youtube_api_key: urlReaderHasYoutubeApiKey,
      url_reader_has_supadata_api_key: urlReaderHasSupadataApiKey,
      url_reader_supadata_allow_auto: this.parseBoolean(settingsObj.url_reader_supadata_allow_auto, process.env.URL_READER_SUPADATA_ALLOW_AUTO || 'false'),
      url_reader_jina_fallback_enable: this.parseBoolean(settingsObj.url_reader_jina_fallback_enable, process.env.URL_READER_JINA_FALLBACK_ENABLE || 'false'),
      url_reader_has_jina_api_key: urlReaderHasJinaApiKey,
      web_search_has_api_key: webSearchHasApiKey,
      web_search_scope: settingsObj.web_search_scope || process.env.WEB_SEARCH_SCOPE || 'webpage',
      web_search_include_summary: this.parseBoolean(settingsObj.web_search_include_summary, process.env.WEB_SEARCH_INCLUDE_SUMMARY || 'false'),
      web_search_include_raw: this.parseBoolean(settingsObj.web_search_include_raw, process.env.WEB_SEARCH_INCLUDE_RAW || 'false'),
      web_search_parallel_max_engines: this.parseIntInRange(
        settingsObj.web_search_parallel_max_engines,
        process.env.WEB_SEARCH_PARALLEL_MAX_ENGINES,
        1,
        WEB_SEARCH_ENGINES.length,
        3,
      ),
      web_search_parallel_max_queries_per_call: this.parseIntInRange(
        settingsObj.web_search_parallel_max_queries_per_call,
        process.env.WEB_SEARCH_PARALLEL_MAX_QUERIES_PER_CALL,
        1,
        3,
        2,
      ),
      web_search_parallel_timeout_ms: this.parseIntInRange(
        settingsObj.web_search_parallel_timeout_ms,
        process.env.WEB_SEARCH_PARALLEL_TIMEOUT_MS,
        1000,
        120000,
        12000,
      ),
      web_search_auto_bilingual_mode: webSearchAutoBilingualMode,
      web_search_auto_read_parallelism: this.parseIntInRange(
        settingsObj.web_search_auto_read_parallelism,
        process.env.WEB_SEARCH_AUTO_READ_PARALLELISM,
        1,
        4,
        2,
      ),
      web_search_auto_read_batch_timeout_ms: this.parseIntInRange(
        settingsObj.web_search_auto_read_batch_timeout_ms,
        process.env.WEB_SEARCH_AUTO_READ_BATCH_TIMEOUT_MS,
        WEB_SEARCH_AUTO_READ_BATCH_TIMEOUT_MS.min,
        WEB_SEARCH_AUTO_READ_BATCH_TIMEOUT_MS.max,
        WEB_SEARCH_AUTO_READ_BATCH_TIMEOUT_MS.fallback,
      ),
      agent_max_tool_iterations: this.parseIntInRange(
        settingsObj.agent_max_tool_iterations,
        process.env.AGENT_MAX_TOOL_ITERATIONS,
        0,
        20,
        4,
      ),
      mcp_global_enabled: this.parseBoolean(settingsObj.mcp_global_enabled, process.env.MCP_GLOBAL_ENABLED || 'true'),
      extension_install_tool_enable: this.parseBoolean(settingsObj.extension_install_tool_enable, process.env.EXTENSION_INSTALL_TOOL_ENABLE || 'true'),
      python_tool_enable: this.parseBoolean(settingsObj.python_tool_enable, process.env.PYTHON_TOOL_ENABLE || 'false'),
      chat_dynamic_skill_runtime_enabled: this.parseBoolean(
        settingsObj.chat_dynamic_skill_runtime_enabled,
        process.env.CHAT_DYNAMIC_SKILL_RUNTIME_ENABLED || 'false',
      ),
      task_trace_enabled: this.parseBoolean(settingsObj.task_trace_enabled, 'false'),
      task_trace_default_on: this.parseBoolean(settingsObj.task_trace_default_on, 'false'),
      task_trace_admin_only: this.parseBoolean(settingsObj.task_trace_admin_only, 'true'),
      task_trace_env: this.parseTaskTraceEnv(settingsObj.task_trace_env),
      task_trace_retention_days: this.parseIntInRange(settingsObj.task_trace_retention_days, process.env.TASK_TRACE_RETENTION_DAYS, 1, 365, 7),
      task_trace_max_events: this.parseIntInRange(settingsObj.task_trace_max_events, process.env.TASK_TRACE_MAX_EVENTS, 100, 200000, 2000),
      task_trace_idle_timeout_ms: this.parseIntInRange(settingsObj.task_trace_idle_timeout_ms, process.env.TASK_TRACE_IDLE_TIMEOUT_MS, 1000, 600000, 30000),
      chat_max_concurrent_streams: this.parseIntInRange(
        settingsObj.chat_max_concurrent_streams,
        process.env.CHAT_MAX_CONCURRENT_STREAMS,
        1,
        8,
        1,
      ),
      assistant_avatar_url: null as string | null,
      assistant_avatar_path: settingsObj.assistant_avatar_path || null,
      model_access_default_anonymous: parseAccessDefault(
        map.get(SYSTEM_SETTINGS_FIELD_MAP.modelAccessDefaultAnonymous),
        'deny',
      ),
      model_access_default_user: parseAccessDefault(
        map.get(SYSTEM_SETTINGS_FIELD_MAP.modelAccessDefaultUser),
        'allow',
      ),
      // 标题智能总结设置
      title_summary_enabled: this.parseBoolean(settingsObj.title_summary_enabled, process.env.TITLE_SUMMARY_ENABLED || 'false'),
      title_summary_max_length: this.parseIntInRange(settingsObj.title_summary_max_length, process.env.TITLE_SUMMARY_MAX_LENGTH, 5, 50, 20),
      title_summary_model_source: (settingsObj.title_summary_model_source || process.env.TITLE_SUMMARY_MODEL_SOURCE || 'current') as 'current' | 'specified',
      title_summary_connection_id: settingsObj.title_summary_connection_id ? Number(settingsObj.title_summary_connection_id) : null,
      title_summary_model_id: settingsObj.title_summary_model_id || null,
      temperature_default: this.parseFloat(settingsObj.temperature_default, 0.7),
      // RAG 文档解析设置
      rag_enabled: this.parseBoolean(settingsObj.rag_enabled, 'false'),
      rag_embedding_connection_id: settingsObj.rag_embedding_connection_id ? Number(settingsObj.rag_embedding_connection_id) : null,
      rag_embedding_model_id: settingsObj.rag_embedding_model_id || null,
      rag_embedding_batch_size: this.parseIntInRange(settingsObj.rag_embedding_batch_size, '1', 1, 128, 1),
      rag_embedding_concurrency: this.parseIntInRange(settingsObj.rag_embedding_concurrency, '1', 1, 16, 1),
      rag_top_k: this.parseIntInRange(settingsObj.rag_top_k, '5', 1, 20, 5),
      rag_relevance_threshold: this.parseFloat(settingsObj.rag_relevance_threshold, 0.3),
      rag_max_context_tokens: this.parseIntInRange(settingsObj.rag_max_context_tokens, '4000', 500, 32000, 4000),
      rag_chunk_size: this.parseIntInRange(settingsObj.rag_chunk_size, '1500', 100, 8000, 1500),
      rag_chunk_overlap: this.parseIntInRange(settingsObj.rag_chunk_overlap, '100', 0, 1000, 100),
      rag_max_file_size_mb: this.parseIntInRange(settingsObj.rag_max_file_size_mb, '50', 1, 200, 50),
      rag_max_pages: this.parseIntInRange(settingsObj.rag_max_pages, '200', 10, 1000, 200),
      rag_retention_days: this.parseIntInRange(settingsObj.rag_retention_days, '30', 1, 365, 30),
      // 知识库设置
      knowledge_base_enabled: parseBooleanSetting(settingsObj.knowledge_base_enabled, false),
      knowledge_base_allow_anonymous: parseBooleanSetting(settingsObj.knowledge_base_allow_anonymous, false),
      knowledge_base_allow_users: parseBooleanSetting(settingsObj.knowledge_base_allow_users, true),
    }

    // 只接受显式配置的基址（含协议补全与校验）；未配置时输出同源相对路径（/chat-images/...），
    // 由浏览器按当前页面 origin 解析。此前用伪请求 new Request('http://localhost') 推导基址，
    // 会把 localhost 改写成局域网（甚至 APIPA）地址且丢掉端口，结果是跨源、慢且缓存分桶。
    const assistantAvatarBase = resolveConfiguredProfileImageBaseUrl(formatted.site_base_url)
    formatted.assistant_avatar_url = resolveProfileImageUrl(formatted.assistant_avatar_path, assistantAvatarBase)

    if (!isAdmin) {
      return {
        brand_text: formatted.brand_text,
        brand_primary: formatted.brand_primary,
        brand_primary_foreground: formatted.brand_primary_foreground,
        brand_background: formatted.brand_background,
        brand_surface: formatted.brand_surface,
        brand_foreground: formatted.brand_foreground,
        brand_muted_foreground: formatted.brand_muted_foreground,
        registration_enabled: formatted.registration_enabled,
        anonymous_retention_days: formatted.anonymous_retention_days,
        anonymous_daily_quota: formatted.anonymous_daily_quota,
        default_user_daily_quota: formatted.default_user_daily_quota,
        battle_allow_anonymous: formatted.battle_allow_anonymous,
        battle_allow_users: formatted.battle_allow_users,
        battle_anonymous_daily_quota: formatted.battle_anonymous_daily_quota,
        battle_user_daily_quota: formatted.battle_user_daily_quota,
        model_access_default_anonymous: formatted.model_access_default_anonymous,
        model_access_default_user: formatted.model_access_default_user,
        web_search_agent_enable: formatted.web_search_agent_enable,
        web_search_enabled_engines: formatted.web_search_enabled_engines,
        web_search_result_limit: formatted.web_search_result_limit,
        web_search_domain_filter: formatted.web_search_domain_filter,
        web_search_has_api_key: formatted.web_search_has_api_key,
        web_search_has_api_key_tavily: formatted.web_search_has_api_key_tavily,
        web_search_has_api_key_brave: formatted.web_search_has_api_key_brave,
        web_search_has_api_key_metaso: formatted.web_search_has_api_key_metaso,
        web_search_has_api_key_exa: formatted.web_search_has_api_key_exa,
        web_search_has_api_key_deepseek: formatted.web_search_has_api_key_deepseek,
        web_search_deepseek_fetch_enable: formatted.web_search_deepseek_fetch_enable,
        url_reader_has_youtube_api_key: formatted.url_reader_has_youtube_api_key,
        url_reader_has_supadata_api_key: formatted.url_reader_has_supadata_api_key,
        url_reader_supadata_allow_auto: formatted.url_reader_supadata_allow_auto,
        url_reader_jina_fallback_enable: formatted.url_reader_jina_fallback_enable,
        url_reader_has_jina_api_key: formatted.url_reader_has_jina_api_key,
        web_search_scope: formatted.web_search_scope,
        web_search_include_summary: formatted.web_search_include_summary,
        web_search_include_raw: formatted.web_search_include_raw,
        web_search_parallel_max_engines: formatted.web_search_parallel_max_engines,
        web_search_parallel_max_queries_per_call: formatted.web_search_parallel_max_queries_per_call,
        web_search_parallel_timeout_ms: formatted.web_search_parallel_timeout_ms,
        web_search_auto_bilingual_mode: formatted.web_search_auto_bilingual_mode,
        web_search_auto_read_parallelism: formatted.web_search_auto_read_parallelism,
        web_search_auto_read_batch_timeout_ms: formatted.web_search_auto_read_batch_timeout_ms,
        mcp_global_enabled: formatted.mcp_global_enabled,
        extension_install_tool_enable: formatted.extension_install_tool_enable,
        python_tool_enable: formatted.python_tool_enable,
        chat_dynamic_skill_runtime_enabled: formatted.chat_dynamic_skill_runtime_enabled,
        assistant_avatar_url: formatted.assistant_avatar_url,
        chat_system_prompt: formatted.chat_system_prompt,
        context_compression_enabled: formatted.context_compression_enabled,
        context_compression_threshold_ratio: formatted.context_compression_threshold_ratio,
        context_compression_tail_messages: formatted.context_compression_tail_messages,
        reasoning_effort_fallback: formatted.openai_reasoning_effort,
        chat_max_concurrent_streams: formatted.chat_max_concurrent_streams,
        // 标题总结设置（所有用户可见）
        title_summary_enabled: formatted.title_summary_enabled,
        title_summary_max_length: formatted.title_summary_max_length,
        title_summary_model_source: formatted.title_summary_model_source,
        title_summary_connection_id: formatted.title_summary_connection_id,
        title_summary_model_id: formatted.title_summary_model_id,
      }
    }
    return formatted
  }

  async updateSystemSettings(payload: Record<string, any>) {
    if (typeof payload.web_search_api_key_deepseek === 'string') {
      if (!this.secretVault) throw new SettingsServiceError('DeepSeek 搜索密钥库不可用', 500)
      await saveDeepseekSearchKey(this.prisma, this.secretVault, payload.web_search_api_key_deepseek)
    }
    if (typeof payload.url_reader_youtube_api_key === 'string') {
      if (!this.secretVault) throw new SettingsServiceError('读页能力密钥库不可用', 500)
      await saveUrlReaderCredential(this.prisma, this.secretVault, 'youtube', payload.url_reader_youtube_api_key)
    }
    if (typeof payload.url_reader_supadata_api_key === 'string') {
      if (!this.secretVault) throw new SettingsServiceError('读页能力密钥库不可用', 500)
      await saveUrlReaderCredential(this.prisma, this.secretVault, 'supadata', payload.url_reader_supadata_api_key)
    }
    if (typeof payload.url_reader_jina_api_key === 'string') {
      if (!this.secretVault) throw new SettingsServiceError('读页能力密钥库不可用', 500)
      await saveUrlReaderCredential(this.prisma, this.secretVault, 'jina', payload.url_reader_jina_api_key)
    }
    const upsert = async (key: string, value: string) => {
      await this.prisma.systemSetting.upsert({
        where: { key },
        update: { value },
        create: { key, value },
      })
    }

    const updates: Array<Promise<unknown>> = []
    let shouldInvalidateBranding = false
    let shouldInvalidateModelAccessDefaults = false
    let shouldInvalidateQuotaPolicy = false
    let shouldInvalidateBattlePolicy = false
    let shouldInvalidateReasoningMaxTokens = false
    let shouldInvalidateSiteBaseUrl = false
    let shouldInvalidateMcpGlobalEnabled = false

    const assignIfNumber = (field: string, value: unknown) => {
      if (typeof value === 'number') {
        updates.push(upsert(field, String(value)))
      }
    }

    if (typeof payload[SYSTEM_SETTINGS_FIELD_MAP.allowRegistration] === 'boolean') {
      updates.push(
        upsert(
          SYSTEM_SETTINGS_FIELD_MAP.allowRegistration,
          String(payload[SYSTEM_SETTINGS_FIELD_MAP.allowRegistration]),
        ),
      )
    }
    if (typeof payload[SYSTEM_SETTINGS_FIELD_MAP.brandText] === 'string') {
      updates.push(upsert(SYSTEM_SETTINGS_FIELD_MAP.brandText, payload[SYSTEM_SETTINGS_FIELD_MAP.brandText]))
      shouldInvalidateBranding = true
    }

    for (const key of BRAND_THEME_STORAGE_KEYS) {
      if (!Object.prototype.hasOwnProperty.call(payload, key)) continue
      const raw = payload[key]
      if (raw === null || (typeof raw === 'string' && raw.trim() === '')) {
        updates.push(upsert(key, ''))
        shouldInvalidateBranding = true
        continue
      }
      if (typeof raw === 'string') {
        const normalized = normalizeBrandHex(raw)
        if (normalized) {
          updates.push(upsert(key, normalized))
          shouldInvalidateBranding = true
        }
      }
    }

    assignIfNumber('sse_heartbeat_interval_ms', payload.sse_heartbeat_interval_ms)
    assignIfNumber('provider_timeout_ms', payload.provider_timeout_ms)
    assignIfNumber('provider_initial_grace_ms', payload.provider_initial_grace_ms)
    assignIfNumber('provider_reasoning_idle_ms', payload.provider_reasoning_idle_ms)
    assignIfNumber('reasoning_keepalive_interval_ms', payload.reasoning_keepalive_interval_ms)
    assignIfNumber('stream_delta_flush_interval_ms', payload.stream_delta_flush_interval_ms)
    assignIfNumber('stream_reasoning_flush_interval_ms', payload.stream_reasoning_flush_interval_ms)
    assignIfNumber('stream_keepalive_interval_ms', payload.stream_keepalive_interval_ms)
    assignIfNumber('stream_delta_chunk_size', payload.stream_delta_chunk_size)
    assignIfNumber('context_compression_threshold_ratio', payload.context_compression_threshold_ratio)
    assignIfNumber('context_compression_tail_messages', payload.context_compression_tail_messages)
    assignIfNumber('chat_image_retention_days', payload.chat_image_retention_days)
    assignIfNumber('web_search_result_limit', payload.web_search_result_limit)
    assignIfNumber('web_search_parallel_max_engines', payload.web_search_parallel_max_engines)
    assignIfNumber('web_search_parallel_max_queries_per_call', payload.web_search_parallel_max_queries_per_call)
    assignIfNumber('web_search_parallel_timeout_ms', payload.web_search_parallel_timeout_ms)
    assignIfNumber('web_search_auto_read_parallelism', payload.web_search_auto_read_parallelism)
    assignIfNumber('web_search_auto_read_batch_timeout_ms', payload.web_search_auto_read_batch_timeout_ms)
    assignIfNumber('agent_max_tool_iterations', payload.agent_max_tool_iterations)
    assignIfNumber('task_trace_retention_days', payload.task_trace_retention_days)
    assignIfNumber('task_trace_max_events', payload.task_trace_max_events)
    assignIfNumber('task_trace_idle_timeout_ms', payload.task_trace_idle_timeout_ms)
    assignIfNumber('chat_max_concurrent_streams', payload.chat_max_concurrent_streams)
    assignIfNumber('title_summary_max_length', payload.title_summary_max_length)
    assignIfNumber('title_summary_connection_id', payload.title_summary_connection_id)
    assignIfNumber('battle_retention_days', payload.battle_retention_days)
    // RAG 数字字段
    assignIfNumber('rag_top_k', payload.rag_top_k)
    assignIfNumber('rag_relevance_threshold', payload.rag_relevance_threshold)
    assignIfNumber('rag_max_context_tokens', payload.rag_max_context_tokens)
    assignIfNumber('rag_chunk_size', payload.rag_chunk_size)
    assignIfNumber('rag_chunk_overlap', payload.rag_chunk_overlap)
    assignIfNumber('rag_max_file_size_mb', payload.rag_max_file_size_mb)
    assignIfNumber('rag_max_pages', payload.rag_max_pages)
    assignIfNumber('rag_retention_days', payload.rag_retention_days)
    assignIfNumber('rag_embedding_batch_size', payload.rag_embedding_batch_size)
    assignIfNumber('rag_embedding_concurrency', payload.rag_embedding_concurrency)

    const boolFields = [
      SYSTEM_SETTINGS_FIELD_MAP.webSearchDeepseekFetchEnable,
      SYSTEM_SETTINGS_FIELD_MAP.urlReaderSupadataAllowAuto,
      SYSTEM_SETTINGS_FIELD_MAP.urlReaderJinaFallbackEnable,
      SYSTEM_SETTINGS_FIELD_MAP.usageEmit,
      SYSTEM_SETTINGS_FIELD_MAP.usageProviderOnly,
      SYSTEM_SETTINGS_FIELD_MAP.contextCompressionEnabled,
      SYSTEM_SETTINGS_FIELD_MAP.reasoningEnabled,
      SYSTEM_SETTINGS_FIELD_MAP.reasoningSaveToDb,
      SYSTEM_SETTINGS_FIELD_MAP.battleAllowAnonymous,
      SYSTEM_SETTINGS_FIELD_MAP.battleAllowUsers,
      SYSTEM_SETTINGS_FIELD_MAP.webSearchAgentEnable,
      SYSTEM_SETTINGS_FIELD_MAP.webSearchIncludeSummary,
      SYSTEM_SETTINGS_FIELD_MAP.webSearchIncludeRaw,
      SYSTEM_SETTINGS_FIELD_MAP.pythonToolEnable,
      SYSTEM_SETTINGS_FIELD_MAP.chatDynamicSkillRuntimeEnabled,
      SYSTEM_SETTINGS_FIELD_MAP.mcpGlobalEnabled,
      SYSTEM_SETTINGS_FIELD_MAP.extensionInstallToolEnable,
      SYSTEM_SETTINGS_FIELD_MAP.taskTraceEnabled,
      SYSTEM_SETTINGS_FIELD_MAP.taskTraceDefaultOn,
      SYSTEM_SETTINGS_FIELD_MAP.taskTraceAdminOnly,
      SYSTEM_SETTINGS_FIELD_MAP.titleSummaryEnabled,
      SYSTEM_SETTINGS_FIELD_MAP.ragEnabled,
      SYSTEM_SETTINGS_FIELD_MAP.knowledgeBaseEnabled,
      SYSTEM_SETTINGS_FIELD_MAP.knowledgeBaseAllowAnonymous,
      SYSTEM_SETTINGS_FIELD_MAP.knowledgeBaseAllowUsers,
    ] as const
    boolFields.forEach((key) => {
      if (typeof payload[key] === 'boolean') {
        updates.push(upsert(key, String(payload[key])))
        if (key === SYSTEM_SETTINGS_FIELD_MAP.mcpGlobalEnabled) {
          shouldInvalidateMcpGlobalEnabled = true
        }
      }
    })

    const accessDefaults: Array<{ key: string; value: unknown }> = [
      {
        key: SYSTEM_SETTINGS_FIELD_MAP.modelAccessDefaultAnonymous,
        value: payload[SYSTEM_SETTINGS_FIELD_MAP.modelAccessDefaultAnonymous],
      },
      {
        key: SYSTEM_SETTINGS_FIELD_MAP.modelAccessDefaultUser,
        value: payload[SYSTEM_SETTINGS_FIELD_MAP.modelAccessDefaultUser],
      },
    ]
    accessDefaults.forEach(({ key, value }) => {
      if (value === undefined) return
      if (value !== 'allow' && value !== 'deny') {
        throw new SettingsServiceError('model access default must be allow or deny', 400)
      }
      updates.push(upsert(key, value))
      shouldInvalidateModelAccessDefaults = true
    })

    const stringFields: Array<{ key: string; value?: unknown }> = [
      { key: 'reasoning_tags_mode', value: payload.reasoning_tags_mode },
      { key: 'reasoning_custom_tags', value: payload.reasoning_custom_tags },
      { key: 'openai_reasoning_effort', value: payload.openai_reasoning_effort },
      { key: 'site_base_url', value: payload.site_base_url },
      { key: 'chat_system_prompt', value: payload.chat_system_prompt },
      { key: 'web_search_api_key_tavily', value: payload.web_search_api_key_tavily },
      { key: 'web_search_api_key_brave', value: payload.web_search_api_key_brave },
      { key: 'web_search_api_key_metaso', value: payload.web_search_api_key_metaso },
      { key: 'web_search_api_key_exa', value: payload.web_search_api_key_exa },
      { key: 'web_search_domain_filter', value: Array.isArray(payload.web_search_domain_filter) ? JSON.stringify(payload.web_search_domain_filter) : undefined },
      { key: 'web_search_scope', value: payload.web_search_scope },
      { key: 'web_search_auto_bilingual_mode', value: payload.web_search_auto_bilingual_mode },
      { key: 'task_trace_env', value: payload.task_trace_env },
      { key: 'title_summary_model_source', value: payload.title_summary_model_source },
      { key: 'title_summary_model_id', value: payload.title_summary_model_id },
      { key: 'rag_embedding_model_id', value: payload.rag_embedding_model_id },
    ]
    stringFields.forEach(({ key, value }) => {
      if (typeof value === 'string') {
        updates.push(upsert(key, value))
        if (key === 'site_base_url') {
          shouldInvalidateSiteBaseUrl = true
        }
      }
    })

    if (Array.isArray(payload.web_search_enabled_engines)) {
      updates.push(upsert('web_search_enabled_engines', JSON.stringify(payload.web_search_enabled_engines)))
    }

    // RAG embedding connection ID (需要特殊处理 null 值)
    if (typeof payload.rag_embedding_connection_id === 'number') {
      updates.push(upsert('rag_embedding_connection_id', String(payload.rag_embedding_connection_id)))
    } else if (payload.rag_embedding_connection_id === null) {
      updates.push(upsert('rag_embedding_connection_id', ''))
    }

    if (typeof payload.anonymous_retention_days === 'number') {
      updates.push(upsert('anonymous_retention_days', String(payload.anonymous_retention_days)))
      shouldInvalidateQuotaPolicy = true
    }
    if (typeof payload.anonymous_daily_quota === 'number') {
      updates.push(upsert('anonymous_daily_quota', String(payload.anonymous_daily_quota)))
      shouldInvalidateQuotaPolicy = true
    }
    if (typeof payload.default_user_daily_quota === 'number') {
      updates.push(upsert('default_user_daily_quota', String(payload.default_user_daily_quota)))
      shouldInvalidateQuotaPolicy = true
    }
    if (typeof payload.battle_anonymous_daily_quota === 'number') {
      updates.push(upsert('battle_anonymous_daily_quota', String(payload.battle_anonymous_daily_quota)))
      shouldInvalidateBattlePolicy = true
    }
    if (typeof payload.battle_user_daily_quota === 'number') {
      updates.push(upsert('battle_user_daily_quota', String(payload.battle_user_daily_quota)))
      shouldInvalidateBattlePolicy = true
    }

    if (payload.assistant_avatar !== undefined) {
      const current = await this.prisma.systemSetting.findUnique({ where: { key: 'assistant_avatar_path' } })
      let storedPath: string | null
      try {
        storedPath = await this.replaceProfileImage(payload.assistant_avatar, { currentPath: current?.value })
      } catch (error) {
        throw new SettingsServiceError('Invalid assistant avatar payload', 400)
      }
      updates.push(upsert('assistant_avatar_path', storedPath || ''))
      shouldInvalidateBranding = true
    }

    if (typeof payload.reasoning_max_output_tokens_default === 'number') {
      updates.push(
        upsert('reasoning_max_output_tokens_default', String(payload.reasoning_max_output_tokens_default)),
      )
      shouldInvalidateReasoningMaxTokens = true
    } else if (payload.reasoning_max_output_tokens_default === null) {
      updates.push(this.prisma.systemSetting.deleteMany({ where: { key: 'reasoning_max_output_tokens_default' } }))
      shouldInvalidateReasoningMaxTokens = true
    }

    if (typeof payload.temperature_default === 'number') {
      updates.push(upsert('temperature_default', String(payload.temperature_default)))
    } else if (payload.temperature_default === null) {
      updates.push(this.prisma.systemSetting.deleteMany({ where: { key: 'temperature_default' } }))
    }

    await Promise.all(updates)

    if (shouldInvalidateBranding) {
      this.invalidateBrandingCache()
    }
    if (shouldInvalidateModelAccessDefaults) {
      this.invalidateModelAccessDefaultsCache()
    }
    if (shouldInvalidateSiteBaseUrl) {
      this.invalidateSiteBaseUrlCache()
    }
    if (shouldInvalidateMcpGlobalEnabled) {
      this.invalidateMcpGlobalEnabledCache()
    }
    if (shouldInvalidateQuotaPolicy || payload.reset_quota_cache) {
      this.invalidateQuotaPolicyCache()
      if (payload.reset_quota_cache) {
        await this.syncSharedAnonymousQuota()
      }
    }
    if (
      shouldInvalidateBattlePolicy ||
      payload.battle_allow_anonymous !== undefined ||
      payload.battle_allow_users !== undefined
    ) {
      this.invalidateBattlePolicyCache()
    }
    if (shouldInvalidateReasoningMaxTokens || payload.reset_reasoning_tokens_cache) {
      this.invalidateReasoningMaxOutputTokensDefaultCache()
      this.invalidateCompletionLimitCache()
    }
    if (
      payload.task_trace_enabled !== undefined ||
      payload.task_trace_default_on !== undefined ||
      payload.task_trace_admin_only !== undefined ||
      payload.task_trace_env !== undefined ||
      payload.task_trace_retention_days !== undefined ||
      payload.task_trace_max_events !== undefined ||
      payload.task_trace_idle_timeout_ms !== undefined
    ) {
      this.invalidateTaskTraceConfig()
    }
  }

  private parseBoolean(value: unknown, fallback: string | undefined) {
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') {
      return value.toLowerCase() === 'true'
    }
    return (fallback || '').toLowerCase() === 'true'
  }

  private parseIntInRange(value: unknown, fallback: string | undefined, min: number, max: number, defaultValue: number) {
    const parsed = Number.parseInt(String(value ?? fallback ?? ''), 10)
    if (Number.isFinite(parsed)) {
      return Math.max(min, Math.min(max, parsed))
    }
    return defaultValue
  }

  private parseFloat(value: unknown, defaultValue: number) {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string') {
      const parsed = Number.parseFloat(value)
      if (Number.isFinite(parsed)) return parsed
    }
    return defaultValue
  }

  private parseDomainFilter(raw: unknown) {
    if (typeof raw === 'string' && raw.trim() !== '') {
      try {
        const parsed = JSON.parse(raw)
        if (Array.isArray(parsed)) {
          return parsed
            .map((item) => (typeof item === 'string' ? item.trim() : ''))
            .filter(Boolean)
        }
      } catch {}
    }
    return []
  }

  private parseWebSearchBilingualMode(value: unknown): 'off' | 'conditional' | 'always' {
    if (typeof value !== 'string') return 'conditional'
    const normalized = value.trim().toLowerCase()
    if (normalized === 'off' || normalized === 'always') return normalized
    return 'conditional'
  }

  private parseTaskTraceEnv(value?: string | null) {
    const normalized = (value || '').toLowerCase()
    if (normalized === 'both' || normalized === 'prod') {
      return normalized
    }
    return 'dev'
  }
}
