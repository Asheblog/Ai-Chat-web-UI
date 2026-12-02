import type { PrismaClient } from '@prisma/client'
import { prisma as defaultPrisma } from '../db'
import { Tokenizer } from '../services/tokenizer/legacy-utils'
import {
  resolveCompletionLimit as defaultResolveCompletionLimit,
  resolveContextLimit as defaultResolveContextLimit,
} from '../services/context/legacy-utils'
import { cleanupExpiredChatImages as defaultCleanupExpiredChatImages } from '../services/attachment/legacy-utils'
import { SecretVaultService } from '../services/secret-vault'
import { ConnectionServiceError } from '../services/connections/connection-service'
import { CHAT_IMAGE_DEFAULT_RETENTION_DAYS } from '../config/storage'
import {
  buildHeaders,
  assertSupportedProvider,
  isLegacySessionAuth,
  type AuthType,
  type ProviderType,
} from '../utils/providers'
import {
  resolveEffortForModel,
  shouldSendTemperature,
} from '../services/catalog/model-generation-parameters'
import { resolveStreamConfig } from '../services/stream/stream-config-resolver'

/** provider 超时的设置契约下限，与 api/settings.ts 的校验保持一致。 */
const MIN_PROVIDER_TIMEOUT_MS = 10_000

/** Anthropic 的 max_tokens 必填；自动模式下用保守值，避免把上下文总上限当输出上限。 */
const AUTO_ANTHROPIC_MAX_OUTPUT_TOKENS = 4096
import { buildChatProviderRequest } from '../utils/chat-provider'
import type { RequestGenerationOptions } from './request-options'
import { BUILTIN_SKILL_SLUGS, normalizeRequestedSkills, type RequestedSkillsPayload } from '../modules/skills/types'
import { buildTaskPlanningPrompt } from './task-planning'
import { WEB_SEARCH_GUIDANCE_PROMPT } from './web-search-prompt'
import {
  loadSystemSettingsMap,
  type PreStreamHistorySnapshot,
  type SystemSettingsMap,
} from '../services/chat/request-context'
import type { SessionWithConnection, SessionWithResolvedConnection } from '../services/chat/chat-service'

type ChatSessionWithConnection = SessionWithConnection
type ChatSessionWithResolvedConnection = SessionWithResolvedConnection

export interface PreparedChatRequest {
  promptTokens: number
  contextLimit: number
  contextRemaining: number
  /** 实际下发的输出上限；null 表示不下发（协议允许省略且没有已知值）。 */
  appliedMaxTokens: number | null
  contextEnabled: boolean
  systemSettings: Record<string, string>
  providerRequest: {
    providerLabel: ProviderType
    providerHost: string | null
    baseUrl: string
    rawModelId: string
    url: string
    headers: Record<string, string>
    authHeader: Record<string, string>
    extraHeaders: Record<string, string>
    body: any
    timeoutMs: number
  }
  messagesPayload: any[]
  baseRequestBody: any
  reasoning: {
    enabled: boolean
    effort: string
  }
  requestedSkills: RequestedSkillsPayload
}

export interface PrepareChatRequestParams {
  session: ChatSessionWithResolvedConnection
  payload: RequestGenerationOptions
  content: string
  images?: Array<{ data: string; mime: string }>
  historyUpperBound?: Date | null
  mode: 'stream' | 'completion'
  personalPrompt?: string | null
  /** 会话上下文开关的解析结果，由调用方用 resolveContextEnabled 解析后传入 */
  contextEnabled?: boolean
  extraSystemPrompts?: string[]
  requestedSkills?: RequestedSkillsPayload
  /** 深度研究 + 联网搜索是否同时可用；决定是否注入计划确认工具流程 */
  deepResearchWebSearchActive?: boolean
  /** RAG 增强上下文（从文档检索获取） */
  ragContext?: string | null
  /** 同 turn 由编排层注入，避免重复 systemSetting.findMany */
  systemSettings?: SystemSettingsMap | null
  /** 同 turn 历史快照，避免重复扫消息 */
  historySnapshot?: PreStreamHistorySnapshot | null
}

export interface ChatRequestBuilderDeps {
  prisma?: PrismaClient
  tokenizer?: Pick<typeof Tokenizer, 'truncateMessages' | 'countConversationTokens'>
  resolveContextLimit?: typeof defaultResolveContextLimit
  resolveCompletionLimit?: typeof defaultResolveCompletionLimit
  cleanupExpiredChatImages?: typeof defaultCleanupExpiredChatImages
  secretVault?: SecretVaultService
}

export class ChatRequestBuilder {
  private protectedBodyKeys = new Set(['model', 'messages', 'stream'])
  private forbiddenHeaderNames = new Set([
    'authorization',
    'proxy-authorization',
    'cookie',
    'set-cookie',
    'host',
    'connection',
    'transfer-encoding',
    'content-length',
    'accept-encoding',
  ])
  private prisma: PrismaClient
  private tokenizer: Pick<typeof Tokenizer, 'truncateMessages' | 'countConversationTokens'>
  private resolveContextLimit: typeof defaultResolveContextLimit
  private resolveCompletionLimit: typeof defaultResolveCompletionLimit
  private cleanupExpiredChatImages: typeof defaultCleanupExpiredChatImages
  private secretVault?: SecretVaultService
  private readonly defaultSessionPromptTemplate = '你是一位乐于助人的AI助手。'

  constructor(deps: ChatRequestBuilderDeps = {}) {
    this.prisma = deps.prisma ?? defaultPrisma
    this.tokenizer = deps.tokenizer ?? Tokenizer
    this.resolveContextLimit = deps.resolveContextLimit ?? defaultResolveContextLimit
    this.resolveCompletionLimit = deps.resolveCompletionLimit ?? defaultResolveCompletionLimit
    this.cleanupExpiredChatImages = deps.cleanupExpiredChatImages ?? defaultCleanupExpiredChatImages
    this.secretVault = deps.secretVault
  }

  async prepare(params: PrepareChatRequestParams): Promise<PreparedChatRequest> {
    if (!params.session.connectionId || !params.session.connection || !params.session.modelRawId) {
      throw new Error('Chat session connection is not ready')
    }
    assertSupportedProvider(params.session.connection.provider)
    const contextEnabled = params.contextEnabled ?? true
    const systemSettings = params.systemSettings ?? (await loadSystemSettingsMap(this.prisma))
    this.scheduleImageCleanup(systemSettings)

    const systemPrompts: Array<{ role: 'system'; content: string }> = []
    const now = new Date()
    const templateVariables = this.buildPromptVariables(now)
    const globalPrompt = (systemSettings.chat_system_prompt || '').toString().trim()
    const personalPrompt = (params.personalPrompt || '').toString().trim()
    const sessionPrompt = (params.session as any).systemPrompt
    const sessionPromptNormalized = typeof sessionPrompt === 'string' ? sessionPrompt.trim() : ''
    // 角色层：会话自定义 → 全局 chat_system_prompt → 内置默认
    // 动态时间占位符在替换前连同日期标签一起移除：当前时间只追加到最后一条用户消息，
    // system prompt 保持逐轮稳定（前缀缓存）；用户手写的字面日期不受影响。
    const sessionPromptTemplated = this.applyPromptTemplate(
      this.stripDynamicTimePlaceholders(sessionPromptNormalized),
      templateVariables,
    )
    const globalPromptTemplated = this.applyPromptTemplate(
      this.stripDynamicTimePlaceholders(globalPrompt),
      templateVariables,
    )
    const defaultPromptTemplated = this.applyPromptTemplate(
      this.stripDynamicTimePlaceholders(this.defaultSessionPromptTemplate),
      templateVariables,
    )
    const primaryPrompt = sessionPromptTemplated || globalPromptTemplated || defaultPromptTemplated
    if (primaryPrompt) {
      systemPrompts.push({ role: 'system', content: primaryPrompt })
    }
    // 偏好层：个人提示词是追加层，不再顶掉角色层
    if (personalPrompt) {
      const templatedPersonal = this.applyPromptTemplate(
        this.stripDynamicTimePlaceholders(personalPrompt),
        templateVariables,
      )
      if (templatedPersonal) {
        systemPrompts.push({ role: 'system', content: `[用户个人偏好]\n${templatedPersonal}` })
      }
    }
    const extraPrompts = Array.isArray(params.extraSystemPrompts) ? params.extraSystemPrompts : []
    for (const item of extraPrompts) {
      const normalized = typeof item === 'string' ? item.trim() : ''
      if (!normalized) continue
      const templated = this.applyPromptTemplate(
        this.stripDynamicTimePlaceholders(normalized),
        templateVariables,
      )
      if (templated) {
        systemPrompts.push({ role: 'system', content: templated })
      }
    }

    const requestedSkills = params.requestedSkills ?? normalizeRequestedSkills(params.payload?.skills)
    const enabledSkillSet = new Set(requestedSkills.builtin)

    if (enabledSkillSet.has(BUILTIN_SKILL_SLUGS.WEB_SEARCH)) {
      systemPrompts.push({
        role: 'system',
        content: WEB_SEARCH_GUIDANCE_PROMPT,
      })
    }
    if (enabledSkillSet.has(BUILTIN_SKILL_SLUGS.DEEP_RESEARCH)) {
      systemPrompts.push({
        role: 'system',
        content:
          params.deepResearchWebSearchActive === true
            ? '你现在处于深度研究（Deep Research）模式。第一步必须调用 research_plan 工具，把完整研究计划提交给用户确认；在收到用户批准之前，绝对不要调用 web_search、read_url 或任何其它工具。研究计划必须包含：title、objective、3-6 个 sub_questions（每个子问题附 1-3 个搜索 keywords）、estimated_tool_rounds 范围、deliverable 固定为 markdown_report_with_citations_pdf。用户批准计划后，交替使用 web_search 和 read_url 收集证据；至少读取若干篇搜索结果原文，并对冲突信息做交叉验证。工具返回的图片证据都只有图片 URL，不含任何识图描述，也不代表图片与正文的实际相关性：搜索结果的图片会附上引擎给出的标题/摘要，read_url 读取网页时图片段只有图片 URL（可能附带页面 alt 文本）。是否需要配图、配哪一张，要你结合标题/摘要（若有）与正文自行判断，拿不准就不要插入。若某个子问题需要新闻配图或现场图，可主动调用 web_search 并设置 scope="image" 来补充图片检索，返回的同样是图片 URL 与引擎标题/摘要。所有关键事实必须记录来源，并在最终报告中用 [1]、[2] 等编号逐段引用。报告必须使用 Markdown 写成完整文档，结构为：标题、摘要、研究背景、分节正文、结论、参考来源列表。应在相应小节使用 Markdown 图片语法插入 1-2 张最相关图片，例如 `![图片描述](图片URL)`；只能使用工具返回的图片 URL，不得编造或外链无关图片。报告完成后，必须调用 export_pdf，把完整 Markdown 报告、标题以及报告所用图片（images 参数）传给该工具生成 PDF；PDF 生成成功后在回答中告知用户可下载。'
            : '你现在处于深度研究（Deep Research）模式，但当前没有可用的联网搜索工具。不要调用 research_plan、web_search 或 read_url。请直接基于对话上下文和已有知识完成研究报告；报告必须使用 Markdown 写成完整文档，结构为：标题、摘要、研究背景、分节正文、结论、参考来源列表，并且必须在显著位置明确标注“本报告未经联网验证，基于模型已有知识生成”。报告完成后，调用 export_pdf 生成 PDF 并在回答中告知用户可下载。'
      })
    }
    if (
      enabledSkillSet.has(BUILTIN_SKILL_SLUGS.WEB_SEARCH) ||
      enabledSkillSet.has(BUILTIN_SKILL_SLUGS.URL_READER)
    ) {
      systemPrompts.push({
        role: 'system',
        content: buildTaskPlanningPrompt(),
      })
    }
    if (enabledSkillSet.has(BUILTIN_SKILL_SLUGS.PYTHON_RUNNER)) {
      systemPrompts.push({
        role: 'system',
        content:
          '你拥有会话级独立 workspace 工具链：python_runner、workspace_git_clone、workspace_list_files、workspace_read_text。生成可下载文件时请写入 /workspace/artifacts（例如 report.xlsx、report.pdf），并在 python_runner 的 downloadable_files 参数中显式声明允许下载的文件路径；未声明文件不会对用户提供下载。需要分析代码仓库时先用 workspace_git_clone 克隆到 /workspace/repos，再用 workspace_list_files / workspace_read_text 浏览。用户上传的附件文件位于 /workspace/input/，你可以用 python_runner 调用 Python 库直接读取任意格式文件（如 openpyxl 读 Excel、PyPDF2/PyMuPDF 读 PDF、python-docx 读 Word、pandas 读 CSV/表格、Pillow 读图片等）；也可用 workspace_read_text 读取纯文本文件。Python 运行在隔离沙箱中：执行阶段默认无外网，请不要在用户代码里手动执行 pip install/apt/curl 等联网安装命令；应直接 import 依赖，缺失依赖会由运行时受控自动安装后重试。为触发自动安装，不要用 try/except 吞掉 ModuleNotFoundError/ImportError。优先使用简短、确定性代码，并通过 print() 输出关键信息。',
      })
    }

    systemPrompts.push({
      role: 'system',
      content:
        '输出请使用 Markdown 语法。若在表格单元格内列出多条内容，请使用 Markdown 列表或换行（例如以 "- " 或 "• " 开头），不要输出 HTML 列表标签（如 <li>/<ul>/<ol>）。',
    })

    // RAG 文档上下文增强 — 移出 system prompt，改为追加到最后一条 user 消息末尾（避免破坏多轮前缀缓存）
    let ragUserSuffix = ''
    if (params.ragContext && params.ragContext.trim()) {
      ragUserSuffix = `[参考文档]\n${params.ragContext.trim()}`
    }

    // 过滤掉清理后变为空的 system prompt（动态时间清理已在模板替换前完成）
    const cleanedSystemPrompts = systemPrompts.filter((sp) => sp.content.length > 0)

    const contextInfo = await this.buildContextMessages({
      sessionId: params.session.id,
      connectionId: params.session.connectionId,
      modelRawId: params.session.modelRawId,
      provider: params.session.connection.provider as ProviderType,
      historySnapshot: params.historySnapshot ?? null,
      actorContent: params.content,
      contextEnabled,
      historyUpperBound: params.historyUpperBound ?? null,
      pinnedSystemMessages: cleanedSystemPrompts,
    })

    const contextMessages = contextInfo.truncatedContext

    const messagesPayload = this.buildMessagesPayload(
      contextMessages,
      params.content,
      params.images ?? [],
    )

    // 将当前日期时间和 RAG 上下文追加到最后一条用户消息末尾
    // 放在既有历史与用户输入之后，避免下轮从 DB 读回历史时首条用户消息即发生前缀分叉
    const dateString = templateVariables['day time']
    const cacheSafeSuffix = ragUserSuffix
      ? `${ragUserSuffix}\n\n[当前时间: ${dateString}]`
      : `[当前时间: ${dateString}]`
    if (messagesPayload.length > 0) {
      this.appendUserContent(messagesPayload, cacheSafeSuffix)
    }

    const reasoning = this.resolveReasoningOptions({
      payload: params.payload,
      session: params.session,
      settings: systemSettings,
    })

    const shouldSendTemp = shouldSendTemperature({
      provider: params.session.connection.provider as ProviderType,
      thinkingDialect: params.session.connection.thinkingDialect,
      reasoningEnabled: reasoning.enabled,
    })
    const temperature = shouldSendTemp
      ? await this.resolveTemperature({
          connectionId: params.session.connectionId,
          rawModelId: params.session.modelRawId,
          connectionPrefixId: params.session.connection.prefixId,
          systemSettings,
        })
      : null

    let baseRequestBody: any = {
      model: params.session.modelRawId,
      messages: messagesPayload,
      stream: params.mode === 'stream',
      ...(temperature != null ? { temperature } : {}),
    }
    // 未解析到输出上限时不下发 max_tokens：不能把上下文总上限当成输出上限。
    if (contextInfo.appliedMaxTokens != null) {
      baseRequestBody.max_tokens = contextInfo.appliedMaxTokens
    }

    this.applyReasoningOptions(baseRequestBody, reasoning, params.session.connection.thinkingDialect)
    const customBodyResult = this.applyCustomBody(baseRequestBody, params.payload?.custom_body)
    baseRequestBody = customBodyResult.mergedBody

    const provider = params.session.connection.provider as ProviderType
    const providerHost = this.safeResolveHost(params.session.connection.baseUrl)?.toLowerCase() ?? null
    const supportsAutoPromptCacheKey =
      provider === 'openai_responses' ||
      (provider === 'openai' && (providerHost === 'openai.com' || providerHost === 'api.openai.com'))

    if (baseRequestBody.prompt_cache_key === null) {
      delete baseRequestBody.prompt_cache_key
    } else if (
      supportsAutoPromptCacheKey &&
      baseRequestBody.prompt_cache_key === undefined &&
      typeof params.session.id === 'number' &&
      Number.isFinite(params.session.id) &&
      params.session.id > 0
    ) {
      baseRequestBody.prompt_cache_key = `aichat:session:${params.session.id}`
    }

    const providerRequest = await this.buildProviderRequest({
      session: params.session,
      baseRequestBody,
      messagesPayload,
      systemSettings,
      mode: params.mode,
      customHeaders: params.payload?.custom_headers,
    })

    return {
      promptTokens: contextInfo.promptTokens,
      contextLimit: contextInfo.contextLimit,
      contextRemaining: contextInfo.contextRemaining,
      appliedMaxTokens: contextInfo.appliedMaxTokens,
      contextEnabled,
      systemSettings,
      providerRequest,
      messagesPayload,
      baseRequestBody: { ...baseRequestBody },
      reasoning,
      requestedSkills,
    }
  }

  private async buildContextMessages(params: {
    sessionId: number
    connectionId: number
    modelRawId: string
    provider: ProviderType
    actorContent: string
    contextEnabled: boolean
    historyUpperBound: Date | null
    historySnapshot?: PreStreamHistorySnapshot | null
    pinnedSystemMessages: Array<{ role: 'system'; content: string }>
  }) {
    const contextLimit = await this.resolveContextLimit({
      connectionId: params.connectionId,
      rawModelId: params.modelRawId,
      provider: params.provider,
    })

    const pinned = params.pinnedSystemMessages
    const pinnedTokens = pinned.length
      ? await this.tokenizer.countConversationTokens(pinned)
      : 0
    const remainingBudget = Math.max(0, contextLimit - pinnedTokens)

    let truncatedConversation: Array<{ role: string; content: string }>
    let compressionSummaries: Array<{ role: string; content: string }> = []
    if (params.contextEnabled) {
      let ungroupedMessages: Array<{ id: number; role: string; content: string; createdAt: Date }>
      let groupedMessageRefs: Array<{ id: number; messageGroupId: number | null; createdAt: Date }>
      let groups: Array<{ id: number; summary: string; metadataJson?: string | null }>

      if (params.historySnapshot) {
        ungroupedMessages = params.historySnapshot.messages
          .filter((msg) => msg.messageGroupId == null)
          .map((msg) => ({
            id: msg.id,
            role: msg.role,
            content: msg.content,
            createdAt: msg.createdAt,
          }))
        groupedMessageRefs = params.historySnapshot.messages
          .filter((msg) => typeof msg.messageGroupId === 'number')
          .map((msg) => ({
            id: msg.id,
            messageGroupId: msg.messageGroupId,
            createdAt: msg.createdAt,
          }))
        groups = params.historySnapshot.groups
      } else {
        const messageWhere: Record<string, unknown> = {
          sessionId: params.sessionId,
          ...(params.historyUpperBound ? { createdAt: { lte: params.historyUpperBound } } : {}),
        }

        const [loadedUngrouped, loadedGroupedRefs] = await Promise.all([
          (this.prisma as any).message.findMany({
            where: {
              ...messageWhere,
              messageGroupId: null,
            },
            select: {
              id: true,
              role: true,
              content: true,
              createdAt: true,
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          }) as Promise<Array<{ id: number; role: string; content: string; createdAt: Date }>>,
          (this.prisma as any).message.findMany({
            where: {
              ...messageWhere,
              messageGroupId: { not: null },
            },
            select: {
              id: true,
              messageGroupId: true,
              createdAt: true,
            },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          }) as Promise<Array<{ id: number; messageGroupId: number | null; createdAt: Date }>>,
        ])
        ungroupedMessages = loadedUngrouped
        groupedMessageRefs = loadedGroupedRefs

        const groupedIds = Array.from(
          new Set(
            groupedMessageRefs
              .map((item) => (typeof item.messageGroupId === 'number' ? item.messageGroupId : null))
              .filter((id): id is number => id != null),
          ),
        )
        groups =
          groupedIds.length > 0
            ? ((await (this.prisma as any).messageGroup.findMany({
                where: {
                  id: { in: groupedIds },
                  cancelledAt: null,
                },
                select: {
                  id: true,
                  summary: true,
                  metadataJson: true,
                },
              })) as Array<{ id: number; summary: string; metadataJson?: string | null }>)
            : []
      }

      const conversationItems: Array<{
        role: string
        content: string
        createdAt: Date
        sortKey: string
      }> = ungroupedMessages.map((msg) => ({
        role: msg.role,
        content: msg.content,
        createdAt: msg.createdAt,
        sortKey: `m:${msg.id}`,
      }))

      // 压缩摘要独立收集，将置于固定位置（system prompt 之后、对话历史之前），
      // 而非按时间顺序插入对话中。此举可稳定 DeepSeek 缓存前缀。
      compressionSummaries = []

      if (groupedMessageRefs.length > 0 && groups.length > 0) {
        const groupById = new Map(groups.map((group) => [group.id, group]))
        const groupedStats = new Map<number, { count: number; lastCreatedAt: Date; lastMessageId: number }>()

        for (const item of groupedMessageRefs) {
          if (typeof item.messageGroupId !== 'number') continue
          if (!groupById.has(item.messageGroupId)) continue
          const previous = groupedStats.get(item.messageGroupId)
          if (!previous) {
            groupedStats.set(item.messageGroupId, {
              count: 1,
              lastCreatedAt: item.createdAt,
              lastMessageId: item.id,
            })
            continue
          }
          groupedStats.set(item.messageGroupId, {
            count: previous.count + 1,
            lastCreatedAt:
              item.createdAt.getTime() >= previous.lastCreatedAt.getTime()
                ? item.createdAt
                : previous.lastCreatedAt,
            lastMessageId: Math.max(previous.lastMessageId, item.id),
          })
        }

        for (const [groupId, stats] of groupedStats.entries()) {
          const group = groupById.get(groupId)
          if (!group?.summary?.trim()) continue
          const countFromMetadata = this.parseCompressedCountFromMetadata(group.metadataJson)
          const compressedCount =
            typeof countFromMetadata === 'number' && countFromMetadata > 0
              ? countFromMetadata
              : stats.count
          // 压缩摘要置于固定位置（system prompt 之后），不插入对话时间线中
          compressionSummaries.push({
            role: 'system',
            content: this.buildCompressionSummaryMessage(group.summary, compressedCount),
          })
        }
      }

      const conversation = conversationItems
        .sort((a, b) => {
          const timeDiff = a.createdAt.getTime() - b.createdAt.getTime()
          if (timeDiff !== 0) return timeDiff
          return a.sortKey.localeCompare(b.sortKey)
        })
        .map((item) => ({ role: item.role, content: item.content }))
        .filter((msg) => msg.role !== 'user' || msg.content !== params.actorContent)

      const toTruncate = conversation.concat([{ role: 'user', content: params.actorContent }])
      // 扣除压缩摘要的 token 预算，确保它们始终被包含
      const compressionSummaryTokens = compressionSummaries.length > 0
        ? await this.tokenizer.countConversationTokens(compressionSummaries)
        : 0
      const adjustedBudget = Math.max(1, remainingBudget - compressionSummaryTokens)
      truncatedConversation = await this.tokenizer.truncateMessages(
        toTruncate,
        adjustedBudget,
      )
    } else {
      truncatedConversation = [{ role: 'user', content: params.actorContent }]
    }

    const combined = [...pinned, ...compressionSummaries, ...truncatedConversation]
    const promptTokens = await this.tokenizer.countConversationTokens(combined)
    const contextRemaining = Math.max(0, contextLimit - promptTokens)
    const completionLimit = await this.resolveCompletionLimit({
      connectionId: params.connectionId,
      rawModelId: params.modelRawId,
      provider: params.provider,
    })
    // 自动时按协议要：Anthropic 的 max_tokens 必填，取保守值并被剩余上下文收敛；
    // OpenAI 系可省略，交给厂商按模型默认处理；都不再用上下文总上限当输出上限。
    const protocolAutoLimit =
      params.provider === 'anthropic'
        ? Math.min(AUTO_ANTHROPIC_MAX_OUTPUT_TOKENS, Math.max(1, contextRemaining))
        : null
    const requestedLimit = completionLimit ?? protocolAutoLimit
    const appliedMaxTokens =
      requestedLimit == null
        ? null
        : Math.max(1, Math.min(requestedLimit, Math.max(1, contextRemaining)))

    return {
      truncatedContext: combined,
      promptTokens,
      contextLimit,
      contextRemaining,
      appliedMaxTokens,
    }
  }

  private appendUserContent(
    payload: Array<{ role: string; content: unknown }>,
    suffix: string,
  ) {
    if (!suffix) return
    const lastMsg = payload[payload.length - 1]
    if (!lastMsg || lastMsg.role !== 'user') return
    if (typeof lastMsg.content === 'string') {
      lastMsg.content = lastMsg.content ? `${lastMsg.content}\n\n${suffix}` : suffix
    } else if (Array.isArray(lastMsg.content)) {
      ;(lastMsg.content as Array<{ type: string; text?: string }>).push({
        type: 'text',
        text: suffix,
      })
    }
  }

  private buildMessagesPayload(
    messages: Array<{ role: string; content: string | Array<{ type: string; text?: string; image_url?: { url: string } }> }>,
    content: string,
    images: Array<{ data: string; mime: string }>,
  ) {
    const payload = messages.map((msg) => ({ role: msg.role, content: msg.content }))
    const parts: Array<{ type: string; text?: string; image_url?: { url: string } }> = []
    const text = content?.trim() || ''
    if (text) {
      parts.push({ type: 'text', text })
    }
    if (images && images.length) {
      for (const image of images) {
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${image.mime};base64,${image.data}` },
        })
      }
    }
    if (parts.length > 0) {
      const last = payload[payload.length - 1]
      if (last && last.role === 'user' && last.content === content) {
        payload[payload.length - 1] = { role: 'user', content: parts }
      } else {
        payload.push({ role: 'user', content: parts })
      }
    }
    return payload
  }

  private buildCompressionSummaryMessage(summary: string, compressedCount: number) {
    const safeCount = Number.isFinite(compressedCount) && compressedCount > 0 ? compressedCount : 1
    return `[历史对话压缩摘要，共 ${safeCount} 条消息]\n${summary.trim()}`
  }

  private parseCompressedCountFromMetadata(raw?: string | null): number | null {
    if (!raw || typeof raw !== 'string') return null
    try {
      const parsed = JSON.parse(raw)
      const count = Number((parsed as any)?.compressedCount)
      if (Number.isFinite(count) && count > 0) {
        return Math.floor(count)
      }
    } catch {}
    return null
  }

  private buildPromptVariables(now: Date) {
    const pad = (value: number) => value.toString().padStart(2, '0')
    const year = now.getFullYear()
    const month = pad(now.getMonth() + 1)
    const day = pad(now.getDate())
    const hour = pad(now.getHours())
    const minute = pad(now.getMinutes())
    const offsetMinutes = -now.getTimezoneOffset()
    const sign = offsetMinutes >= 0 ? '+' : '-'
    const absMinutes = Math.abs(offsetMinutes)
    const offsetHours = pad(Math.floor(absMinutes / 60))
    const offsetRest = pad(absMinutes % 60)
    const timezoneOffset = `UTC${sign}${offsetHours}:${offsetRest}`
    const localTime = `${year}-${month}-${day} ${hour}:${minute}`
    const dayTimeValue = `${localTime} (${timezoneOffset})`
    return { 'day time': dayTimeValue, localTime, timezoneOffset }
  }

  private applyPromptTemplate(
    template: string | null | undefined,
    variables: Record<string, string>,
  ) {
    const normalized = (template || '').toString().trim()
    if (!normalized) return ''
    let result = normalized
    for (const [key, value] of Object.entries(variables)) {
      if (!key) continue
      const pattern = new RegExp(`\\{\\s*${key.replace(/\s+/g, '\\s+')}\\s*\\}`, 'gi')
      result = result.replace(pattern, value)
    }
    return result
  }

  /**
   * 移除动态时间占位符及其紧随的日期标签（{day time}/{localTime}），只处理模板本身。
   * 当前时间只追加到最后一条用户消息，system prompt 不保留逐轮变化的日期；
   * 用户手写的字面日期（含带 UTC 偏移的截止时间）保持原样，不按格式猜删。
   */
  private stripDynamicTimePlaceholders(template: string): string {
    if (!template) return ''
    let result = template
    for (const placeholder of ['day\\s*time', 'localTime']) {
      const placeholderPattern = `\\{\\s*${placeholder}\\s*\\}`
      result = result
        .replace(
          new RegExp(
            `(?:今天日期是|当前日期是|当前时间是|今天是|日期：|时间：)[：:]?\\s*${placeholderPattern}`,
            'gi',
          ),
          '',
        )
        .replace(new RegExp(placeholderPattern, 'gi'), '')
    }
    if (result === template) return result
    return result.replace(/^[，,。、；;：:\s]+/, '').trim()
  }

  private resolveReasoningOptions(params: {
    payload: RequestGenerationOptions
    session: ChatSessionWithConnection
    settings: Record<string, string>
  }) {
    const fallbackEnabled =
      (params.settings.reasoning_enabled ??
        (process.env.REASONING_ENABLED ?? 'true'))
        .toString()
        .toLowerCase() !== 'false'

    const enabled =
      typeof params.payload?.reasoningEnabled === 'boolean'
        ? params.payload.reasoningEnabled
        : params.session.reasoningEnabled ?? fallbackEnabled

    const requested = (
      params.payload?.reasoningEffort ||
      params.session.reasoningEffort ||
      params.settings.openai_reasoning_effort ||
      process.env.OPENAI_REASONING_EFFORT ||
      ''
    ).toString()

    // 默认 Auto：没有显式强度、或该协议/方言无法表达时不下发任何强度字段。
    const connection = params.session.connection
    const applied =
      enabled && connection
        ? resolveEffortForModel(
            {
              provider: connection.provider as ProviderType,
              thinkingDialect: connection.thinkingDialect,
              rawModelId: params.session.modelRawId,
            },
            requested,
          )
        : null

    return {
      enabled: Boolean(enabled),
      effort: applied ?? '',
    }
  }

  private applyReasoningOptions(
    body: any,
    reasoning: { enabled: boolean; effort: string },
    thinkingDialect?: string | null,
  ) {
    delete body.reasoning_effort
    delete body.thinking
    if (reasoning.enabled && reasoning.effort) {
      body.reasoning_effort = reasoning.effort
    }
    if (thinkingDialect === 'deepseek_compat') {
      body.thinking = { type: reasoning.enabled ? 'enabled' : 'disabled' }
    }
  }

  private async buildProviderRequest(params: {
    session: ChatSessionWithResolvedConnection
    baseRequestBody: any
    messagesPayload: any[]
    systemSettings: Record<string, string>
    mode: 'stream' | 'completion'
    customHeaders?: Array<{ name: string; value: string }>
  }) {
    const provider = params.session.connection.provider as ProviderType
    const baseUrl = params.session.connection.baseUrl.replace(/\/+$/, '')
    const extraHeaders = this.parseHeadersJson(params.session.connection.headersJson)
    // 旧版 session 认证没有鉴权头实现：必须显式失败，绝不能把它当成无认证请求静默发出。
    if (isLegacySessionAuth(params.session.connection.authType)) {
      throw new ConnectionServiceError(
        '此连接使用已移除的 Session 认证，未发送任何请求。请在系统设置中重新选择认证方式并填写 API Key。',
        400,
      )
    }
    let decryptedKey: string | undefined
    if (params.session.connection.authType === 'bearer') {
      const secretVaultId = params.session.connection.secretVaultId
      if (!secretVaultId) {
        throw new ConnectionServiceError('连接缺少 secretVaultId，无法获取 API Key', 400)
      }
      if (!this.secretVault) {
        throw new ConnectionServiceError('Secret Vault 未注入，无法解密 API Key', 500)
      }
      decryptedKey = await this.secretVault.decryptById(secretVaultId).catch(() => {
        throw new ConnectionServiceError('无法解密连接密钥，Secret Vault 解密失败', 500)
      })
    }

    const providerHeaders = await buildHeaders(
      provider,
      params.session.connection.authType as AuthType,
      decryptedKey,
      extraHeaders,
    )
    const mergedHeaders = this.mergeCustomHeaders(providerHeaders, extraHeaders, params.customHeaders)

    const authHeader: Record<string, string> = {}
    for (const [key, value] of Object.entries(mergedHeaders)) {
      const lower = key.toLowerCase()
      if (lower === 'content-type') {
        continue
      }
      if (extraHeaders[key] !== undefined) {
        continue
      }
      authHeader[key] = value
    }

    const { url, body } = buildChatProviderRequest({
      provider,
      baseUrl,
      rawModelId: params.session.modelRawId!,
      body: params.baseRequestBody,
      stream: params.mode === 'stream',
    })

    const timeoutMs = this.resolveProviderTimeout(params.systemSettings)

    return {
      providerLabel: provider,
      providerHost: this.safeResolveHost(baseUrl),
      baseUrl,
      rawModelId: params.session.modelRawId!,
      url,
      headers: mergedHeaders,
      authHeader,
      extraHeaders,
      body,
      timeoutMs,
    }
  }

  private applyCustomBody(
    base: Record<string, any>,
    custom?: Record<string, any>,
  ): { mergedBody: Record<string, any>; blockedKeys: string[] } {
    if (!custom || typeof custom !== 'object' || Array.isArray(custom)) {
      return { mergedBody: base, blockedKeys: [] }
    }
    const blocked: string[] = []
    const mergeObject = (
      target: Record<string, any>,
      source: Record<string, any>,
      path: string,
    ) => {
      for (const [key, value] of Object.entries(source)) {
        const nextPath = path ? `${path}.${key}` : key
        if (this.protectedBodyKeys.has(key)) {
          blocked.push(nextPath)
          continue
        }
        if (
          value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          typeof target[key] === 'object' &&
          target[key] !== null &&
          !Array.isArray(target[key])
        ) {
          target[key] = mergeObject({ ...(target[key] as Record<string, any>) }, value, nextPath)
        } else {
          target[key] = value
        }
      }
      return target
    }

    return {
      mergedBody: mergeObject({ ...base }, custom, ''),
      blockedKeys: blocked,
    }
  }

  private mergeCustomHeaders(
    providerHeaders: Record<string, string>,
    extraHeaders: Record<string, string>,
    customHeaders?: Array<{ name: string; value: string }>,
  ): Record<string, string> {
    if (!customHeaders || customHeaders.length === 0) {
      return providerHeaders
    }
    const merged: Record<string, string> = { ...providerHeaders }
    for (const header of customHeaders) {
      const name = (header?.name || '').trim()
      const value = (header?.value || '').trim()
      if (!name || !value) {
        continue
      }
      const lower = name.toLowerCase()
      if (this.forbiddenHeaderNames.has(lower) || lower.startsWith('proxy-') || lower.startsWith('sec-')) {
        continue
      }
      const headerExists = Object.keys(extraHeaders).some((k) => k.toLowerCase() === lower)
      if (headerExists) {
        continue
      }
      const mergedHasSame = Object.keys(merged).some((k) => k.toLowerCase() === lower)
      if (mergedHasSame) {
        continue
      }
      merged[name] = value
    }
    return merged
  }

  private async resolveTemperature(params: {
    connectionId: number
    rawModelId: string
    connectionPrefixId?: string | null
    systemSettings: Record<string, string>
  }): Promise<number> {
    const { connectionId, rawModelId, connectionPrefixId, systemSettings } = params
    const normalizedRawId = (rawModelId || '').trim()
    const normalizedPrefix = (connectionPrefixId || '').trim()
    const modelIdCandidates = new Set<string>([normalizedRawId])
    if (normalizedPrefix) {
      modelIdCandidates.add(`${normalizedPrefix}.${normalizedRawId}`)
    }
    const catalogRows = await this.prisma.modelCatalog.findMany({
      where: {
        connectionGroupId: connectionId,
        OR: [
          { rawId: normalizedRawId },
          { modelId: { in: Array.from(modelIdCandidates) } },
        ],
      },
      select: {
        metaJson: true,
      },
      orderBy: [
        { manualOverride: 'desc' },
        { lastFetchedAt: 'desc' },
        { id: 'desc' },
      ],
      take: 8,
    })
    for (const row of catalogRows) {
      const modelOverride = this.parseTemperatureValue(row?.metaJson)
      if (modelOverride !== null) {
        return modelOverride
      }
    }
    const systemDefault = this.parseTemperatureValue(systemSettings.temperature_default)
    if (systemDefault !== null) {
      return systemDefault
    }
    return 0.7
  }

  private parseTemperatureValue(raw: unknown): number | null {
    if (raw == null || raw === '') return null
    let value: unknown = raw
    if (typeof raw === 'string') {
      try {
        const parsedJson = JSON.parse(raw)
        if (parsedJson && typeof parsedJson === 'object' && 'temperature' in (parsedJson as any)) {
          value = (parsedJson as any).temperature
        }
      } catch {
        value = raw
      }
    }
    const numeric = typeof value === 'number' ? value : Number.parseFloat(String(value))
    if (!Number.isFinite(numeric) || numeric < 0 || numeric > 2) return null
    return numeric
  }

  private scheduleImageCleanup(settings: Record<string, string>) {
    const raw =
      settings.chat_image_retention_days ||
      process.env.CHAT_IMAGE_RETENTION_DAYS ||
      `${CHAT_IMAGE_DEFAULT_RETENTION_DAYS}`
    const parsed = Number.parseInt(raw, 10)
    const retention = Number.isFinite(parsed) ? parsed : CHAT_IMAGE_DEFAULT_RETENTION_DAYS
    this.cleanupExpiredChatImages(retention).catch((error) => {
      console.warn('[chat] cleanupExpiredChatImages failed', {
        error: error instanceof Error ? error.message : error,
      })
    })
  }

  private resolveProviderTimeout(settings: Record<string, string>) {
    // 复用共享流式配置解析：未配置时 120000（与 shared/API 默认一致），显式值优先。
    const { providerTimeoutMs } = resolveStreamConfig({ sysMap: settings, env: process.env })
    // 设置契约下限 10000（api/settings.ts 的 min），避免过短超时打断正常生成。
    return Math.max(MIN_PROVIDER_TIMEOUT_MS, providerTimeoutMs)
  }

  private safeResolveHost(baseUrl: string): string | null {
    try {
      const parsed = new URL(baseUrl)
      return parsed.hostname
    } catch {
      return null
    }
  }

  private parseHeadersJson(raw?: string | null): Record<string, string> {
    if (!raw) return {}
    try {
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return Object.fromEntries(
          Object.entries(parsed).map(([key, value]) => [key, String(value)]),
        )
      }
    } catch {}
    return {}
  }
}
