import type { BrandThemeColors } from "@aichat/shared";
import type {
  ClientUpdateCheckResult,
  ClientUpdateInfo,
  ClientUpdatePersistedState,
} from "@aichat/shared/client-update";
import type { AuthUser, Pagination } from "@aichat/shared/api-contract";
import type {
  ChatStreamChunk,
  GeneratedImage,
  ToolCallStatus,
  UsageStats,
  WorkspaceArtifact,
} from "@aichat/shared/chat-stream-contract";
import type { RichMessagePayload } from "@aichat/shared/rich-payload";
import type { ToolEvent } from "@aichat/shared/tool-events";
import type { WebSearchEngine } from "@aichat/shared/web-search-contract";

export type DesktopUser = AuthUser;

/**
 * 登录态只表达“已认证的用户”。明文 token 由主进程凭据库持有，
 * 永不跨 IPC 回传渲染进程（ADR 0053）。
 */
export type AuthSession = {
  user: DesktopUser;
};

/** 主进程对登录/注册响应的凭据边界投影：不包含 token。 */
export type AuthCredentialPayload = {
  user?: DesktopUser;
  signedIn?: boolean;
};

export type RegisterResult =
  | { kind: "signed-in"; session: AuthSession; message?: string }
  | { kind: "pending"; user: DesktopUser; message?: string };

export type ServerProfile = {
  id: string;
  name: string;
  endpoint: string;
  lastConnectedAt: string;
  brandText?: string | null;
  brandTheme?: BrandThemeColors | null;
  allowInsecure?: boolean;
};

export type BrandingInfo = BrandThemeColors & {
  brand_text?: string | null;
};

export type AppInfo = {
  version?: string;
  name?: string;
  buildTime?: string;
  [key: string]: unknown;
};

export type PersonalSettings = {
  /** 服务端在用户从未选择模型时返回三项全 null。 */
  preferred_model?: {
    modelId: string | null;
    connectionId: number | null;
    rawId: string | null;
  } | null;
  avatar_url?: string | null;
  username?: string | null;
  personal_prompt?: string | null;
  context_enabled?: boolean;
};

export type PersonalSettingsUpdatePayload = {
  preferred_model?: {
    modelId: string;
    connectionId: number | null;
    rawId: string;
  } | null;
  personal_prompt?: string | null;
  context_enabled?: boolean;
  username?: string;
};

export type ReasoningEffort = "low" | "medium" | "high" | "max" | "xhigh" | "unset";

export type DesktopSystemSettings = {
  pythonToolEnable: boolean;
  webSearchAgentEnable: boolean;
  webSearchHasApiKey: boolean;
  webSearchEnabledEngines: WebSearchEngine[];
  webSearchHasApiKeyMetaso: boolean;
  webSearchScope: string;
  webSearchIncludeSummary: boolean;
  webSearchIncludeRaw: boolean;
  titleSummaryEnabled: boolean;
  titleSummaryMaxLength: number;
  taskTraceEnabled: boolean;
  taskTraceDefaultOn: boolean;
  reasoningEnabled: boolean;
  openaiReasoningEffort: ReasoningEffort;
  /** undefined 表示服务端未返回该字段（非管理员白名单），不等于“已关闭”。 */
  ragEnabled?: boolean;
  /** undefined 表示服务端未返回该字段，不能据此判定知识库不可用。 */
  knowledgeBaseEnabled?: boolean;
  chatMaxConcurrentStreams?: number;
};

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedColorScheme = "light" | "dark";
export type SendKeyMode = "enter" | "ctrl_enter";

export type DesktopPreferences = {
  themeMode: ThemeMode;
  syncServerBrand: boolean;
  defaultReasoningEnabled: boolean;
  defaultCotExpanded: boolean;
  defaultReasoningEffort: ReasoningEffort;
  defaultWebSearchEnabled: boolean;
  defaultPythonToolEnabled: boolean;
  defaultDeepResearchEnabled: boolean;
  webSearchScope: string;
  sendKeyMode: SendKeyMode;
  desktopNotifications: boolean;
  /** 点击窗口关闭按钮时隐藏到系统托盘；退出需通过托盘右键菜单。 */
  closeToTray: boolean;
  /** 启动时自动向 GitHub Releases 检查新版本。 */
  autoCheckUpdates: boolean;
};

export type DesktopUpdateState = ClientUpdatePersistedState;

export type DesktopUpdateCheckResponse =
  | {
      checked: true;
      result: ClientUpdateCheckResult;
      skippedVersion: string | null;
      shouldPrompt: boolean;
    }
  | {
      checked: false;
      skippedReason: "disabled" | "cooldown" | "unsupported-platform";
      skippedVersion: string | null;
      lastCheckedAt: string | null;
      lastResult: ClientUpdateCheckResult | null;
    };

export type { ClientUpdateCheckResult, ClientUpdateInfo, ClientUpdatePersistedState };

export type ChatSession = {
  id: number;
  userId?: number | null;
  connectionId?: number | null;
  modelRawId?: string | null;
  modelLabel?: string | null;
  title: string;
  createdAt: string;
  pinnedAt?: string | null;
  reasoningEnabled?: boolean | null;
  reasoningEffort?: ReasoningEffort | null;
  systemPrompt?: string | null;
  knowledgeBaseIds?: number[] | null;
  lastMessagePreview?: string | null;
  lastMessageAt?: string | null;
  _count?: {
    messages: number;
  };
};

export type SessionPagination = Pagination;

export type SessionListPayload = {
  sessions: ChatSession[];
  pagination: SessionPagination;
};

export type ModelItem = {
  id: string;
  rawId: string;
  name: string;
  provider: string;
  channelName?: string;
  connectionId?: number | null;
  modelType?: "chat" | "embedding" | "both";
  accessDecision?: "allow" | "deny";
  capabilities?: {
    vision?: boolean;
    reasoning?: boolean;
    toolCall?: boolean;
    imageGeneration?: boolean;
  };
  contextWindow?: number | null;
};

export type CreateSessionPayload = {
  modelId: string;
  title?: string;
  connectionId?: number;
  rawId?: string;
  reasoningEnabled?: boolean;
  reasoningEffort?: ReasoningEffort;
  systemPrompt?: string;
  knowledgeBaseIds?: number[];
};

export type UpdateSessionPayload = {
  title?: string;
  pinned?: boolean;
  reasoningEnabled?: boolean;
  reasoningEffort?: ReasoningEffort | null;
  systemPrompt?: string | null;
  knowledgeBaseIds?: number[];
};

export type SwitchSessionModelPayload = {
  modelId: string;
  connectionId?: number;
  rawId?: string;
};

export type ChatMessageRole = "user" | "assistant" | "system" | "compressedGroup";

export type ChatMessageMetrics = {
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  firstTokenLatencyMs?: number | null;
  responseTimeMs?: number | null;
  tokensPerSecond?: number | null;
};

export type ChatMessage = {
  id: number | string;
  stableKey?: string;
  streamedLocally?: true;
  sessionId: number;
  role: ChatMessageRole | string;
  content: string;
  clientMessageId: string | null;
  parentMessageId?: number | null;
  variantIndex?: number | null;
  reasoning?: string | null;
  streamReasoning?: string | null;
  reasoningDurationSeconds?: number | null;
  toolEvents?: ToolEvent[];
  images?: string[];
  generatedImages?: GeneratedImage[];
  artifacts?: WorkspaceArtifact[];
  richPayload?: RichMessagePayload | null;
  usage?: UsageStats | null;
  metrics?: ChatMessageMetrics | null;
  compressedMessages?: Array<{
    id: number;
    role: string;
    content: string;
    createdAt: string;
  }>;
  messageGroupId?: number | null;
  /** 压缩组是否展开；后端 messageGroup 投影返回，未投影时缺失。 */
  expanded?: boolean;
  metadata?: Record<string, unknown> | null;
  replyToMessageId?: number | null;
  streamStatus?: string | null;
  streamError?: string | null;
  createdAt: string;
};

export type MessagePagination = Pagination;

export type MessageListPayload = {
  messages: ChatMessage[];
  pagination: MessagePagination;
};

export type { ChatStreamChunk };

export type StreamMessagePayload = {
  sessionId: number;
  content?: string;
  clientMessageId: string;
  replyToMessageId?: number;
  images?: Array<{ data: string; mime: string }>;
  reasoningEnabled?: boolean;
  reasoningEffort?: Exclude<ReasoningEffort, "unset">;
  saveReasoning?: boolean;
  traceEnabled?: boolean;
  contextEnabled?: boolean;
  skills?: {
    builtin?: string[];
    enabled?: Array<{
      skillId: number;
      versionId: number;
      overrides?: Record<string, unknown>;
    }>;
    overrides?: Record<string, Record<string, unknown>>;
  };
  knowledgeBaseIds?: number[];
};

export type WorkspaceFileUploadResult = {
  filename: string;
  originalName: string;
  mimeType: string;
  fileSize: number;
  workspacePath: string;
};

export type StopToolsResult = {
  accepted: boolean;
  reason?: string;
};

/** 深度研究计划确认的四种决策，与后端 researchPlanRespondSchema 一致。 */
export type ResearchPlanDecision = "approve" | "adjust" | "cancel" | "continue";

export type ResearchPlanRespondResult = {
  sessionId: number;
  toolCallId: string;
  revision: number;
};

export type KnowledgeBaseItem = {
  id: number;
  name: string;
  description?: string | null;
  isPublic?: boolean;
  documentCount?: number;
  _count?: {
    documents?: number;
  };
};

export type SkillOptionItem = {
  id: number;
  slug: string;
  displayName: string;
  description?: string | null;
  defaultVersion?: {
    id: number;
    version: string;
    riskLevel?: string | null;
  } | null;
  sessionBinding?: {
    id: number;
    enabled: boolean;
    versionId: number;
  } | null;
};

export type McpSessionTool = {
  id?: number;
  connectionId?: number;
  connectionName?: string;
  name?: string;
  originalName?: string;
  description?: string | null;
  enabled?: boolean;
  status?: ToolCallStatus;
};

export type SessionDocumentItem = {
  id: number;
  filename: string;
  originalName: string;
  mimeType: string;
  fileSize: number;
  status: string;
  chunkCount?: number;
  workspacePath?: string;
  source?: "rag" | "workspace";
};

export type PendingImageAttachment = {
  id: string;
  uri: string;
  mime: string;
  data: string; // base64 without data: prefix
  fileName?: string;
  sizeBytes?: number;
};
