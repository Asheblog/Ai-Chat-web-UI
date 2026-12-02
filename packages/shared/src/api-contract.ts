/**
 * 跨端 API 契约 —— backend / frontend / mobile 共用。
 *
 * 只放「线上传输」的 DTO 与通用信封；UI 状态、组件 Props 留在各端。
 * 同时 re-export 流式协议中已被三端共用的基础类型，作为统一入口。
 */

export type AuthClientType = 'web' | 'desktop' | 'mobile'

export type AuthErrorCode =
  | 'AUTH_TOKEN_EXPIRED'
  | 'AUTH_TOKEN_INVALID'
  | 'AUTH_TOKEN_MISSING'
  | 'AUTH_REFRESH_EXPIRED'
  | 'AUTH_REFRESH_INVALID'
  | 'AUTH_SESSION_REVOKED'
  | 'AUTH_ACCOUNT_DISABLED'
  | 'AUTH_ACCOUNT_PENDING'
  | 'AUTH_PASSWORD_INCORRECT'
  | 'AUTH_INVALID_CREDENTIALS'

export interface ApiResponse<T = unknown> {
  success: boolean
  data?: T
  error?: string
  message?: string
  code?: AuthErrorCode | string
}

export interface Pagination {
  page: number
  limit: number
  total: number
  totalPages: number
}

export interface ModelPreference {
  modelId: string | null
  connectionId: number | null
  rawId: string | null
}

export type ModelPreferenceDTO = ModelPreference

/** 系统提示词长度默认上限；后端可用环境变量覆盖。 */
export const DEFAULT_MAX_SYSTEM_PROMPT_LENGTH = 12000

export interface AuthUser {
  id: number
  username: string
  role: 'ADMIN' | 'USER'
  status: 'PENDING' | 'ACTIVE' | 'DISABLED'
  createdAt?: string | Date
  avatarUrl?: string | null
  personalPrompt?: string | null
  contextEnabled?: boolean
  preferredModel?: ModelPreference | null
}

export interface AuthResponse {
  user: AuthUser
  token: string
  /** ISO-8601 UTC timestamp for access token expiration. */
  accessExpiresAt?: string
  /** Returned for Bearer clients (desktop/mobile); omitted for web which uses HttpOnly cookie. */
  refreshToken?: string
  /** ISO-8601 UTC timestamp for refresh token expiration. */
  refreshExpiresAt?: string
  /** AuthSession UUID. */
  sessionId?: string
}

export interface RegisterResponse {
  user: AuthUser
  token?: string
  /** ISO-8601 UTC timestamp for access token expiration. */
  accessExpiresAt?: string
  /** Returned for Bearer clients (desktop/mobile); omitted for web which uses HttpOnly cookie. */
  refreshToken?: string
  /** ISO-8601 UTC timestamp for refresh token expiration. */
  refreshExpiresAt?: string
  /** AuthSession UUID. */
  sessionId?: string
}

export interface RefreshAuthResponse {
  user: AuthUser
  token: string
  accessExpiresAt: string
  refreshToken?: string
  refreshExpiresAt: string
  sessionId: string
}

export interface AuthSessionInfo {
  id: string
  clientType: AuthClientType
  deviceName: string | null
  userAgent: string | null
  ipAddress: string | null
  createdAt: string
  lastUsedAt: string
  expiresAt: string
  current: boolean
}

export interface AuthSessionsResponse {
  sessions: AuthSessionInfo[]
}

// 流式协议基础类型统一入口（实现仍以 chat-stream-contract / tool-events 为准）
export type {
  ActorQuota,
  ActorQuotaScope,
  ApiErrorType,
  ChatStreamChunk,
  ChatStreamChunkType,
  GeneratedImage,
  ResearchPlanApprovalState,
  ResearchPlanPayload,
  ResearchPlanSubQuestion,
  ToolCallPhase,
  ToolCallSource,
  ToolCallStatus,
  ToolEventDetails,
  ToolEventStage,
  ToolInterventionState,
  UsageStats,
  WebSearchHit,
  WorkspaceArtifact,
} from './chat-stream-contract.js'

export type { ToolEvent } from './tool-events.js'
