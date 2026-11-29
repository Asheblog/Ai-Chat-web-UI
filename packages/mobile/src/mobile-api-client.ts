import { readSseStream } from "@aichat/shared/sse-reader";
import type { ApiResponse } from "@aichat/shared/api-contract";
import { parseSystemSettingsPayload } from "@aichat/shared/settings-codec";
import { isWebSearchScope } from "@aichat/shared/web-search-contract";

import type { AuthSession, MobileUser, RegisterResult } from "./auth-types";
import { parseStreamLines } from "./chat-stream-parser";
import type { ChatMessage, ChatStreamChunk, MessageListPayload, StreamMessagePayload } from "./chat-types";
import type {
  ChatSession,
  CreateSessionPayload,
  ModelItem,
  SessionListPayload,
  SwitchSessionModelPayload,
  UpdateSessionPayload,
} from "./session-types";
import type {
  AppInfo,
  BrandingInfo,
  KnowledgeBaseItem,
  McpSessionTool,
  MobileSystemSettings,
  PersonalSettings,
  ReasoningEffort,
  SessionDocumentItem,
  SkillOptionItem,
} from "./types/mobile";

type AuthPayload = {
  user?: MobileUser;
  token?: string;
};

type ApiClientOptions = {
  endpoint: string;
  getToken?: () => string | null;
  onUnauthorized?: (failedToken: string) => void | Promise<void>;
};

type RequestOptions = {
  body?: unknown;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  authenticated?: boolean;
};

type StreamRequestOptions = {
  body: StreamMessagePayload;
  signal?: AbortSignal;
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

export type WorkspaceFileUploadResult = {
  filename: string;
  originalName: string;
  mimeType: string;
  fileSize: number;
  workspacePath: string;
};

function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  if (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "max" ||
    value === "xhigh" ||
    value === "unset"
  ) {
    return value;
  }
  return "unset";
}

/**
 * 将 `/api/settings/system` 快照归一化为移动端结构。
 *
 * 字段映射与默认值复用 `@aichat/shared/settings-codec`（Web 同一份契约），移动端只保留
 * 两处差异：非管理员响应只带 `reasoning_effort_fallback`；缺失的 rag/知识库开关保持
 * undefined（未知），而不是当作“已关闭”。
 */
export function normalizeSystemSettings(raw: Record<string, unknown>): MobileSystemSettings {
  const parsed = parseSystemSettingsPayload(raw);
  const hasField = (key: string) => Object.prototype.hasOwnProperty.call(raw, key);
  const scope = parsed.webSearchScope;

  return {
    pythonToolEnable: Boolean(parsed.pythonToolEnable),
    webSearchAgentEnable: Boolean(parsed.webSearchAgentEnable),
    webSearchHasApiKey: Boolean(parsed.webSearchHasApiKey),
    webSearchEnabledEngines: parsed.webSearchEnabledEngines ?? [],
    webSearchHasApiKeyMetaso: Boolean(parsed.webSearchHasApiKeyMetaso),
    webSearchScope: isWebSearchScope(scope) ? scope : "webpage",
    webSearchIncludeSummary: Boolean(parsed.webSearchIncludeSummary),
    webSearchIncludeRaw: Boolean(parsed.webSearchIncludeRaw),
    titleSummaryEnabled: Boolean(parsed.titleSummaryEnabled),
    titleSummaryMaxLength: parsed.titleSummaryMaxLength ?? 20,
    taskTraceEnabled: Boolean(parsed.taskTraceEnabled),
    taskTraceDefaultOn: Boolean(parsed.taskTraceDefaultOn),
    reasoningEnabled: parsed.reasoningEnabled ?? true,
    // 空串/缺省都按 unset 处理：请求省略显式强度，由服务端沿用系统默认。
    openaiReasoningEffort: normalizeReasoningEffort(
      raw.openai_reasoning_effort ?? raw.reasoning_effort_fallback ?? parsed.openaiReasoningEffort,
    ),
    ragEnabled: hasField("rag_enabled") ? Boolean(parsed.ragEnabled) : undefined,
    knowledgeBaseEnabled: hasField("knowledge_base_enabled")
      ? Boolean(parsed.knowledgeBaseEnabled)
      : undefined,
    chatMaxConcurrentStreams: parsed.chatMaxConcurrentStreams ?? 1,
  };
}

export class MobileApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = "MobileApiError";
  }
}

export class UnauthorizedApiError extends MobileApiError {
  constructor(message = "登录状态已失效，请重新登录。") {
    super(message, 401);
    this.name = "UnauthorizedApiError";
  }
}

export class MobileApiClient {
  private readonly endpoint: string;
  private readonly getToken?: () => string | null;
  private readonly onUnauthorized?: (failedToken: string) => void | Promise<void>;

  constructor(options: ApiClientOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.getToken = options.getToken;
    this.onUnauthorized = options.onUnauthorized;
  }

  getEndpoint() {
    return this.endpoint;
  }

  getAuthToken(): string | null {
    return this.getToken?.() ?? null;
  }

  async getBranding(): Promise<BrandingInfo> {
    const branding = await this.request<BrandingInfo | null | undefined>("/api/settings/branding");
    if (
      !branding ||
      typeof branding !== "object" ||
      Array.isArray(branding) ||
      (branding.brand_text != null && typeof branding.brand_text !== "string")
    ) {
      throw new MobileApiError("服务端返回了无效的品牌配置。");
    }
    return branding;
  }

  async getAppInfo(): Promise<AppInfo> {
    return this.request<AppInfo>("/api/settings/app-info");
  }

  /**
   * 读取当前用户可见的系统设置快照。
   *
   * 权限不可用（403）或服务端未提供该路由（404）时返回 null，让调用方区分
   * “读不到设置”与“管理员确实关闭了全部能力”；网络错误与 5xx 继续抛出。
   */
  async getSystemSettings(): Promise<MobileSystemSettings | null> {
    try {
      const raw = await this.request<Record<string, unknown> | null>("/api/settings/system", {
        authenticated: true,
      });
      if (!raw || typeof raw !== "object") return null;
      return normalizeSystemSettings(raw);
    } catch (error) {
      if (error instanceof MobileApiError && (error.status === 404 || error.status === 403)) {
        return null;
      }
      throw error;
    }
  }

  async login(username: string, password: string): Promise<AuthSession> {
    const payload = await this.request<AuthPayload>("/api/auth/login", {
      method: "POST",
      body: { username, password },
    });

    if (!payload.user || !payload.token) {
      throw new MobileApiError("登录响应缺少认证信息，请稍后重试。");
    }

    return { user: payload.user, token: payload.token };
  }

  async register(username: string, password: string): Promise<RegisterResult> {
    const payload = await this.request<AuthPayload>("/api/auth/register", {
      method: "POST",
      body: { username, password },
    });

    if (!payload.user) {
      throw new MobileApiError("注册响应缺少用户信息，请稍后重试。");
    }

    if (payload.token) {
      return {
        kind: "signed-in",
        session: { user: payload.user, token: payload.token },
      };
    }

    return {
      kind: "pending",
      user: payload.user,
      message: "注册已提交，请等待管理员审批后再登录。",
    };
  }

  async getCurrentUser(): Promise<MobileUser> {
    const user = await this.request<MobileUser>("/api/auth/me", {
      authenticated: true,
    });

    if (!user) {
      throw new MobileApiError("无法读取当前用户信息。");
    }

    return user;
  }

  async logout(): Promise<void> {
    await this.request<void>("/api/auth/logout", {
      method: "POST",
      authenticated: true,
    });
  }

  async getSessions(page = 1, limit = 100): Promise<SessionListPayload> {
    return this.request<SessionListPayload>(`/api/sessions?page=${page}&limit=${limit}`, {
      authenticated: true,
    });
  }

  async getModels(): Promise<ModelItem[]> {
    return this.request<ModelItem[]>("/api/catalog/models", {
      authenticated: true,
    });
  }

  async createSession(payload: CreateSessionPayload): Promise<ChatSession> {
    return this.request<ChatSession>("/api/sessions", {
      method: "POST",
      authenticated: true,
      body: payload,
    });
  }

  async updateSession(sessionId: number, updates: UpdateSessionPayload): Promise<ChatSession> {
    return this.request<ChatSession>(`/api/sessions/${sessionId}`, {
      method: "PUT",
      authenticated: true,
      body: updates,
    });
  }

  async switchSessionModel(sessionId: number, payload: SwitchSessionModelPayload): Promise<ChatSession> {
    return this.request<ChatSession>(`/api/sessions/${sessionId}/model`, {
      method: "PUT",
      authenticated: true,
      body: payload,
    });
  }

  async deleteSession(sessionId: number): Promise<void> {
    await this.request<void>(`/api/sessions/${sessionId}`, {
      method: "DELETE",
      authenticated: true,
    });
  }

  async clearSessionMessages(sessionId: number): Promise<void> {
    await this.request<void>(`/api/sessions/${sessionId}/messages`, {
      method: "DELETE",
      authenticated: true,
    });
  }

  async getMessages(
    sessionId: number,
    limit = 100,
    page: number | "latest" = "latest",
  ): Promise<MessageListPayload> {
    return this.request<MessageListPayload>(
      `/api/chat/sessions/${sessionId}/messages?page=${page}&limit=${limit}`,
      { authenticated: true },
    );
  }

  async getMessageProgress(sessionId: number, messageId: number): Promise<ChatMessage> {
    const data = await this.request<{ message?: ChatMessage } | null>(
      `/api/chat/sessions/${sessionId}/messages/${messageId}/progress`,
      { authenticated: true },
    );
    if (!data?.message) {
      throw new MobileApiError("未能读取该消息的过程详情，请刷新后重试。");
    }
    return data.message;
  }

  async summarizeSessionTitle(sessionId: number, content: string): Promise<{ title: string }> {
    return this.request<{ title: string }>(`/api/chat/sessions/${sessionId}/summarize-title`, {
      method: "POST",
      authenticated: true,
      body: { content },
    });
  }

  /**
   * 回应深度研究计划确认。审批注册表与当前 SSE 流同生命周期（不落库），
   * 断线或流结束后只能重新发起研究，不能靠本地状态恢复。
   */
  async respondToResearchPlan(
    sessionId: number,
    toolCallId: string,
    decision: ResearchPlanDecision,
    feedback?: string,
  ): Promise<ResearchPlanRespondResult> {
    return this.request<ResearchPlanRespondResult>("/api/chat/stream/research-plan/respond", {
      method: "POST",
      authenticated: true,
      body: {
        sessionId,
        toolCallId,
        decision,
        ...(feedback ? { feedback } : {}),
      },
    });
  }

  async *streamMessage(options: StreamRequestOptions): AsyncGenerator<ChatStreamChunk, void, unknown> {
    const token = this.getToken?.() ?? null;
    if (!token) {
      throw new UnauthorizedApiError();
    }

    let response: Response;
    try {
      response = await fetch(`${this.endpoint}/api/chat/stream`, {
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(options.body),
        signal: options.signal,
      });
    } catch (error) {
      if (isAbortError(error)) {
        throw error;
      }
      throw new MobileApiError("无法连接服务端，请确认网络和服务端地址。");
    }

    if (response.status === 401) {
      await this.onUnauthorized?.(token);
      throw new UnauthorizedApiError();
    }

    if (!response.ok) {
      const message = await readErrorMessage(response);
      throw new MobileApiError(message ?? `发送失败，服务端返回 ${response.status}。`, response.status);
    }

    if (!response.body || typeof response.body.getReader !== "function") {
      throw new MobileApiError("当前运行环境不支持流式读取，请使用独立安装构建。");
    }

    let completed = false;

    for await (const line of readSseStream(response)) {
      const parsed = parseStreamLines(`${line}\n`);
      completed ||= parsed.completed;
      for (const chunk of parsed.chunks) {
        yield chunk;
      }
      if (parsed.terminated) {
        break;
      }
    }

    if (!completed) {
      throw new MobileApiError("流式回复已中断，请重试。");
    }
  }

  async cancelStream(sessionId: number, clientMessageId: string, messageId?: number | null): Promise<void> {
    const body: Record<string, unknown> = { sessionId, clientMessageId };
    if (typeof messageId === "number" && Number.isFinite(messageId)) {
      body.messageId = messageId;
    }

    await this.request<void>("/api/chat/stream/cancel", {
      method: "POST",
      authenticated: true,
      body,
    });
  }

  async stopTools(
    sessionId: number,
    clientMessageId?: string,
    messageId?: number | null,
  ): Promise<StopToolsResult> {
    const body: Record<string, unknown> = { sessionId };
    if (clientMessageId) body.clientMessageId = clientMessageId;
    if (typeof messageId === "number" && Number.isFinite(messageId)) {
      body.messageId = messageId;
    }

    const data = await this.request<StopToolsResult | undefined>("/api/chat/stream/stop-tools", {
      method: "POST",
      authenticated: true,
      body,
    });
    return {
      accepted: Boolean(data?.accepted),
      reason: typeof data?.reason === "string" ? data.reason : undefined,
    };
  }

  async regenerateMessage(sessionId: number, messageId: number): Promise<{ userMessageId: number }> {
    return this.request<{ userMessageId: number }>("/api/chat/regenerate", {
      method: "POST",
      authenticated: true,
      body: { sessionId, messageId },
    });
  }

  async uploadDocument(
    file: { uri: string; name: string; mimeType?: string },
    sessionId?: number,
  ): Promise<{ documentId: number; filename?: string; originalName?: string }> {
    const formData = new FormData();
    formData.append("file", {
      uri: file.uri,
      name: file.name,
      type: file.mimeType || "application/octet-stream",
    } as unknown as Blob);

    if (typeof sessionId === "number" && Number.isFinite(sessionId)) {
      formData.append("sessionId", String(sessionId));
    }

    return this.uploadMultipart<{ documentId: number; filename?: string; originalName?: string }>(
      "/api/documents/upload",
      formData,
      "上传文档失败，请检查网络和服务端地址。",
      "文档上传失败",
    );
  }

  async uploadWorkspaceFile(
    sessionId: number,
    file: { uri: string; name: string; mimeType?: string },
  ): Promise<WorkspaceFileUploadResult> {
    const formData = new FormData();
    formData.append("file", {
      uri: file.uri,
      name: file.name,
      type: file.mimeType || "application/octet-stream",
    } as unknown as Blob);

    return this.uploadMultipart<WorkspaceFileUploadResult>(
      `/api/chat/sessions/${sessionId}/files`,
      formData,
      "上传工作区文件失败，请检查网络和服务端地址。",
      "文件上传失败",
    );
  }

  async deleteWorkspaceFile(sessionId: number, workspacePath: string): Promise<void> {
    await this.request<void>(
      `/api/chat/sessions/${sessionId}/files?path=${encodeURIComponent(workspacePath)}`,
      {
        method: "DELETE",
        authenticated: true,
      },
    );
  }

  private async uploadMultipart<T>(
    path: string,
    formData: FormData,
    networkErrorMessage: string,
    fallbackErrorPrefix: string,
  ): Promise<T> {
    const token = this.getToken?.() ?? null;
    if (!token) {
      throw new UnauthorizedApiError();
    }

    let response: Response;
    try {
      response = await fetch(`${this.endpoint}${path}`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
        },
        body: formData,
      });
    } catch {
      throw new MobileApiError(networkErrorMessage);
    }

    let body: ApiResponse<T> | null = null;
    try {
      body = (await response.json()) as ApiResponse<T>;
    } catch {
      body = null;
    }

    if (response.status === 401) {
      await this.onUnauthorized?.(token);
      throw new UnauthorizedApiError(body?.error);
    }

    if (!response.ok || body?.success === false || !body?.data) {
      throw new MobileApiError(
        body?.error ?? `${fallbackErrorPrefix}（${response.status}）。`,
        response.status,
      );
    }

    return body.data;
  }

  async getSessionDocuments(sessionId: number): Promise<SessionDocumentItem[]> {
    return this.request<SessionDocumentItem[]>(`/api/documents/session/${sessionId}`, {
      authenticated: true,
    });
  }

  async detachDocument(documentId: number, sessionId: number): Promise<void> {
    await this.request<void>(`/api/documents/${documentId}/detach/${sessionId}`, {
      method: "DELETE",
      authenticated: true,
    });
  }

  async getKnowledgeBases(): Promise<KnowledgeBaseItem[]> {
    return this.request<KnowledgeBaseItem[]>("/api/knowledge-bases", {
      authenticated: true,
    });
  }

  async getSessionSkillOptions(sessionId: number): Promise<SkillOptionItem[]> {
    const data = await this.request<{ items?: SkillOptionItem[] }>(
      `/api/skills/session-options?sessionId=${sessionId}`,
      { authenticated: true },
    );
    return Array.isArray(data?.items) ? data.items : [];
  }

  async updateSessionSkillBinding(
    sessionId: number,
    body: { skillId: number; versionId: number; enabled: boolean },
  ): Promise<void> {
    await this.request<unknown>(`/api/skills/sessions/${sessionId}`, {
      method: "PUT",
      body,
      authenticated: true,
    });
  }

  async getSessionMcpTools(sessionId: number): Promise<McpSessionTool[]> {
    const data = await this.request<McpSessionTool[]>(`/api/mcp/sessions/${sessionId}/tools`, {
      authenticated: true,
    });
    return Array.isArray(data) ? data : [];
  }

  async getPersonalSettings(): Promise<PersonalSettings> {
    return this.request<PersonalSettings>("/api/settings/personal", {
      authenticated: true,
    });
  }

  async updatePersonalSettings(payload: PersonalSettingsUpdatePayload): Promise<PersonalSettings> {
    return this.request<PersonalSettings>("/api/settings/personal", {
      method: "PUT",
      authenticated: true,
      body: payload,
    });
  }

  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const headers: Record<string, string> = {
      Accept: "application/json",
    };

    if (options.body !== undefined) {
      headers["Content-Type"] = "application/json";
    }

    const token = options.authenticated ? this.getToken?.() ?? null : null;
    if (options.authenticated) {
      if (!token) {
        throw new UnauthorizedApiError();
      }
      headers.Authorization = `Bearer ${token}`;
    }

    let response: Response;
    try {
      response = await fetch(`${this.endpoint}${path}`, {
        method: options.method ?? "GET",
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
      });
    } catch {
      throw new MobileApiError("无法连接服务端，请确认网络和服务端地址。");
    }

    let body: ApiResponse<T> | null = null;
    try {
      body = (await response.json()) as ApiResponse<T>;
    } catch {
      body = null;
    }

    if (response.status === 401) {
      if (token) await this.onUnauthorized?.(token);
      throw new UnauthorizedApiError(body?.error);
    }

    if (!response.ok || body?.success === false) {
      throw new MobileApiError(body?.error ?? `请求失败，服务端返回 ${response.status}。`, response.status);
    }

    return body?.data as T;
  }
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

async function readErrorMessage(response: Response) {
  try {
    const body = (await response.json()) as ApiResponse;
    return body.error ?? body.message ?? null;
  } catch {
    return null;
  }
}
