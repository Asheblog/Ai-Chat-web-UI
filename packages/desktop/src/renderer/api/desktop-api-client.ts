import {
  createInFlightDeduper,
  createTtlCache,
  type InFlightDeduper,
  type TtlCache,
} from "@aichat/shared/cache-utils";
import { parseSystemSettingsPayload } from "@aichat/shared/settings-codec";
import { isWebSearchScope } from "@aichat/shared/web-search-contract";
import type { DesktopBridge, ProxyStreamEvent, ProxyUploadFile, ProxyUploadRequest } from "../../shared/ipc-contract";
import type {
  AppInfo,
  AuthSession,
  AuthCredentialPayload,
  BrandingInfo,
  ChatMessage,
  ChatSession,
  ChatStreamChunk,
  CreateSessionPayload,
  DesktopSystemSettings,
  DesktopUser,
  KnowledgeBaseItem,
  McpSessionTool,
  MessageListPayload,
  ModelItem,
  PersonalSettings,
  PersonalSettingsUpdatePayload,
  ReasoningEffort,
  RegisterResult,
  ResearchPlanDecision,
  ResearchPlanRespondResult,
  SessionDocumentItem,
  SessionListPayload,
  SkillOptionItem,
  StopToolsResult,
  StreamMessagePayload,
  SwitchSessionModelPayload,
  UpdateSessionPayload,
  WorkspaceFileUploadResult,
} from "../../shared/types";
import { parseStreamLines } from "./chat-stream-parser";

export type {
  PersonalSettingsUpdatePayload,
  ResearchPlanDecision,
  ResearchPlanRespondResult,
  StopToolsResult,
  WorkspaceFileUploadResult,
};

export type DesktopApiClientOptions = {
  profileId: string;
  endpoint: string;
  allowInsecure?: boolean;
  bridge?: DesktopBridge["api"];
  onUnauthorized?: () => void | Promise<void>;
  mediaScope?: string;
  cacheTtlMs?: number;
  cacheNow?: () => number;
};

const DEFAULT_READ_CACHE_TTL_MS = 30_000;
const DEFAULT_READ_CACHE_MAX_ENTRIES = 64;

const CACHE_KEYS = {
  branding: "branding",
  personalSettings: "personal-settings",
  knowledgeBases: "knowledge-bases",
  sessionSkills: (sessionId: number) => `session-skills:${sessionId}`,
  sessionMcp: (sessionId: number) => `session-mcp:${sessionId}`,
} as const;

type RequestOptions = {
  body?: unknown;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  authenticated?: boolean;
};

type StreamRequestOptions = {
  body: StreamMessagePayload;
  signal?: AbortSignal;
};

export type UploadFileInput = ProxyUploadFile;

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

export function normalizeSystemSettings(raw: Record<string, unknown>): DesktopSystemSettings {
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

export class DesktopApiError extends Error {
  constructor(
    message: string,
    readonly status: number | null = null,
    readonly code?: string,
  ) {
    super(message);
    this.name = "DesktopApiError";
  }
}

export class UnauthorizedApiError extends DesktopApiError {
  constructor(message = "登录状态已失效，请重新登录。") {
    super(message, 401);
    this.name = "UnauthorizedApiError";
  }
}

let streamCounter = 0;

function createStreamId(): string {
  streamCounter += 1;
  return `stream-${Date.now()}-${streamCounter}`;
}

export class DesktopApiClient {
  private readonly profileId: string;
  private readonly endpoint: string;
  private readonly allowInsecure?: boolean;
  private readonly bridge?: DesktopBridge["api"];
  private readonly onUnauthorized?: () => void | Promise<void>;
  private mediaScope: string | null;
  private readonly readCache: TtlCache<string, unknown>;
  private readonly inFlight: InFlightDeduper<string, unknown>;
  private cacheEpoch = 0;

  constructor(options: DesktopApiClientOptions) {
    this.profileId = options.profileId;
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.allowInsecure = options.allowInsecure;
    this.bridge = options.bridge;
    this.onUnauthorized = options.onUnauthorized;
    this.mediaScope = options.mediaScope?.trim() || null;
    this.readCache = createTtlCache<string, unknown>({
      ttlMs: options.cacheTtlMs ?? DEFAULT_READ_CACHE_TTL_MS,
      maxEntries: DEFAULT_READ_CACHE_MAX_ENTRIES,
      now: options.cacheNow,
    });
    this.inFlight = createInFlightDeduper<string, unknown>();
  }

  getProfileId(): string {
    return this.profileId;
  }

  getEndpoint(): string {
    return this.endpoint;
  }

  setMediaScope(scope: string | null): void {
    this.mediaScope = scope?.trim() || null;
  }

  getMediaScope(): string | null {
    return this.mediaScope;
  }

  clearCache(): void {
    this.cacheEpoch += 1;
    this.readCache.clear();
    this.inFlight.clear();
  }

  /**
   * 定向失效同样推进代际：失效前发出的在途读既不能回填缓存，
   * 也不能被失效后的读取并进去重（见 readCached 的 dedupKey）。
   */
  private invalidateCachedReads(keys: readonly string[]): void {
    this.cacheEpoch += 1;
    for (const key of keys) {
      this.readCache.delete(key);
    }
  }

  invalidateBrandingCache(): void {
    this.invalidateCachedReads([CACHE_KEYS.branding]);
  }

  invalidateKnowledgeBasesCache(): void {
    this.invalidateCachedReads([CACHE_KEYS.knowledgeBases]);
  }

  invalidatePersonalSettingsCache(): void {
    this.invalidateCachedReads([CACHE_KEYS.personalSettings]);
  }

  invalidateSessionCache(sessionId: number): void {
    this.invalidateCachedReads([
      CACHE_KEYS.sessionSkills(sessionId),
      CACHE_KEYS.sessionMcp(sessionId),
    ]);
  }

  private async readCached<T>(
    key: string,
    loader: () => Promise<T>,
    forceRefresh = false,
  ): Promise<T> {
    if (!forceRefresh) {
      const cached = this.readCache.get(key) as T | undefined;
      if (cached !== undefined) {
        return cached;
      }
    } else {
      this.invalidateCachedReads([key]);
    }

    const capturedEpoch = this.cacheEpoch;
    const dedupKey = `${capturedEpoch}:${key}`;
    return (await this.inFlight.run(dedupKey, async () => {
      const value = await loader();
      if (this.cacheEpoch === capturedEpoch) {
        this.readCache.set(key, value);
      }
      return value;
    })) as T;
  }

  resolveMediaUrl(rawUrl: string): string {
    const apiBridge = this.tryGetBridge();
    if (apiBridge) {
      return apiBridge.resolveMediaUrl(
        this.profileId,
        rawUrl,
        this.endpoint,
        this.mediaScope ?? undefined,
      );
    }
    const trimmed = rawUrl.trim();
    if (!trimmed) return "";
    if (/^(?:https?:|data:|blob:|aichat-media:)/i.test(trimmed)) return trimmed;
    return trimmed.startsWith("/") ? `${this.endpoint}${trimmed}` : `${this.endpoint}/${trimmed}`;
  }

  async getBranding(options?: { forceRefresh?: boolean }): Promise<BrandingInfo> {
    return this.readCached(
      CACHE_KEYS.branding,
      async () => {
        const branding = await this.request<BrandingInfo | null | undefined>(
          "/api/settings/branding",
        );
        if (
          !branding ||
          typeof branding !== "object" ||
          Array.isArray(branding) ||
          (branding.brand_text != null && typeof branding.brand_text !== "string")
        ) {
          throw new DesktopApiError("服务端返回了无效的品牌配置。");
        }
        return branding;
      },
      Boolean(options?.forceRefresh),
    );
  }

  async getAppInfo(): Promise<AppInfo> {
    return this.request<AppInfo>("/api/settings/app-info");
  }

  async getSystemSettings(): Promise<DesktopSystemSettings | null> {
    try {
      const raw = await this.request<Record<string, unknown> | null>("/api/settings/system", {
        authenticated: true,
      });
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
      return normalizeSystemSettings(raw);
    } catch (error) {
      if (error instanceof DesktopApiError && (error.status === 404 || error.status === 403)) {
        return null;
      }
      throw error;
    }
  }

  async login(username: string, password: string): Promise<AuthSession> {
    this.clearCache();
    const payload = await this.request<AuthCredentialPayload>("/api/auth/login", {
      method: "POST",
      body: { username, password },
    });

    // 凭据边界（ADR 0053）：登录令牌由主进程写入 safeStorage，渲染进程只拿用户信息。
    // signedIn 由主进程在被剥离 token 的成功响应上盖章：缺省或 false 说明凭据没有落到本机，
    // 视作登录失败，避免把未持有令牌的响应误挂成已登录会话。
    if (!payload.user || payload.signedIn !== true) {
      throw new DesktopApiError("登录响应缺少认证信息，请稍后重试。");
    }

    this.clearCache();
    return { user: payload.user };
  }

  async register(username: string, password: string): Promise<RegisterResult> {
    this.clearCache();
    const payload = await this.request<AuthCredentialPayload>("/api/auth/register", {
      method: "POST",
      body: { username, password },
    });

    if (!payload.user) {
      throw new DesktopApiError("注册响应缺少用户信息，请稍后重试。");
    }

    if (payload.signedIn === true) {
      this.clearCache();
      return {
        kind: "signed-in",
        session: { user: payload.user },
      };
    }

    return {
      kind: "pending",
      user: payload.user,
      message: "注册已提交，请等待管理员审批后再登录。",
    };
  }

  async getCurrentUser(): Promise<DesktopUser> {
    const user = await this.request<DesktopUser>("/api/auth/me", {
      authenticated: true,
    });
    if (!user) {
      throw new DesktopApiError("无法读取当前用户信息。");
    }
    return user;
  }

  async logout(): Promise<void> {
    try {
      await this.request<void>("/api/auth/logout", {
        method: "POST",
        authenticated: true,
      });
    } finally {
      this.clearCache();
    }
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

  async switchSessionModel(
    sessionId: number,
    payload: SwitchSessionModelPayload,
  ): Promise<ChatSession> {
    return this.request<ChatSession>(`/api/sessions/${sessionId}/model`, {
      method: "PUT",
      authenticated: true,
      body: payload,
    });
  }

  async deleteSession(sessionId: number): Promise<void> {
    try {
      await this.request<void>(`/api/sessions/${sessionId}`, {
        method: "DELETE",
        authenticated: true,
      });
    } finally {
      this.invalidateSessionCache(sessionId);
    }
  }

  async clearSessionMessages(sessionId: number): Promise<void> {
    try {
      await this.request<void>(`/api/sessions/${sessionId}/messages`, {
        method: "DELETE",
        authenticated: true,
      });
    } finally {
      this.invalidateSessionCache(sessionId);
    }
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
      throw new DesktopApiError("未能读取该消息的过程详情，请刷新后重试。");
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
    const apiBridge = this.getBridge();
    const streamId = createStreamId();
    const queue: ProxyStreamEvent[] = [];
    let notify: (() => void) | null = null;
    let finished = false;
    let startSettled = false;
    let abortSent = false;
    let aborted = Boolean(options.signal?.aborted);

    const wake = () => {
      if (notify) {
        const fn = notify;
        notify = null;
        fn();
      }
    };

    const sendStreamAbort = () => {
      if (abortSent || finished || !startSettled) return;
      abortSent = true;
      void apiBridge.streamAbort(streamId);
    };

    const unsubscribe = apiBridge.onStreamEvent((event) => {
      if (event.streamId !== streamId) return;
      queue.push(event);
      if (event.type === "end" || event.type === "error") {
        finished = true;
      }
      wake();
    });

    const onAbort = () => {
      aborted = true;
      sendStreamAbort();
      wake();
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });

    try {
      if (aborted) {
        throw createAbortError();
      }

      let startResult: Awaited<ReturnType<DesktopBridge["api"]["streamStart"]>>;
      try {
        startResult = await apiBridge.streamStart({
          streamId,
          profileId: this.profileId,
          endpoint: this.endpoint,
          path: "/api/chat/stream",
          body: options.body,
          allowInsecure: this.allowInsecure,
        });
      } catch (error) {
        if (aborted) {
          throw createAbortError();
        }
        throw error;
      }

      if (!startResult.ok) {
        finished = true;
        if (aborted) {
          throw createAbortError();
        }
        if (
          startResult.code !== "AUTH_PASSWORD_INCORRECT" &&
          (startResult.unauthorized || startResult.status === 401)
        ) {
          this.clearCache();
          await this.onUnauthorized?.();
          throw new UnauthorizedApiError(startResult.message || undefined);
        }
        throw new DesktopApiError(startResult.message, startResult.status, startResult.code);
      }

      startSettled = true;
      if (aborted) {
        sendStreamAbort();
        throw createAbortError();
      }

      let completed = false;
      let terminated = false;

      while (!terminated) {
        if (aborted) {
          throw createAbortError();
        }

        while (queue.length > 0) {
          if (aborted) {
            throw createAbortError();
          }

          const event = queue.shift()!;
          if (event.type === "line") {
            const parsed = parseStreamLines(`${event.line}\n`);
            completed ||= parsed.completed;
            for (const chunk of parsed.chunks) {
              yield chunk;
              if (aborted) {
                throw createAbortError();
              }
            }
            if (parsed.terminated) {
              terminated = true;
              finished = true;
              break;
            }
          } else if (event.type === "chunk") {
            if (event.chunk.type === "complete" || event.chunk.type === "error") {
              completed = true;
            }
            yield event.chunk;
            if (aborted) {
              throw createAbortError();
            }
            if (event.chunk.type === "error") {
              terminated = true;
              finished = true;
              break;
            }
          } else if (event.type === "end") {
            completed ||= Boolean(event.completed);
            terminated = true;
            finished = true;
            break;
          } else if (event.type === "error") {
            finished = true;
            if (event.unauthorized || event.status === 401) {
              this.clearCache();
              await this.onUnauthorized?.();
              throw new UnauthorizedApiError(event.message || undefined);
            }
            throw new DesktopApiError(event.message, event.status);
          }
        }

        if (terminated) break;
        if (aborted) {
          throw createAbortError();
        }
        if (finished) break;

        await new Promise<void>((resolve) => {
          notify = resolve;
        });
      }

      if (aborted) {
        throw createAbortError();
      }

      if (!completed) {
        throw new DesktopApiError("流式回复已中断，请重试。");
      }
    } finally {
      options.signal?.removeEventListener("abort", onAbort);
      unsubscribe();
      sendStreamAbort();
    }
  }

  async cancelStream(
    sessionId: number,
    clientMessageId: string,
    messageId?: number | null,
  ): Promise<void> {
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
    file: UploadFileInput,
    sessionId?: number,
  ): Promise<{ documentId: number; filename?: string; originalName?: string }> {
    const fields =
      typeof sessionId === "number" && Number.isFinite(sessionId)
        ? { sessionId: String(sessionId) }
        : undefined;

    return this.uploadMultipart<{ documentId: number; filename?: string; originalName?: string }>(
      "/api/documents/upload",
      file,
      fields,
    );
  }

  async uploadWorkspaceFile(
    sessionId: number,
    file: UploadFileInput,
  ): Promise<WorkspaceFileUploadResult> {
    return this.uploadMultipart<WorkspaceFileUploadResult>(
      `/api/chat/sessions/${sessionId}/files`,
      file,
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

  async getKnowledgeBases(options?: { forceRefresh?: boolean }): Promise<KnowledgeBaseItem[]> {
    return this.readCached(
      CACHE_KEYS.knowledgeBases,
      () =>
        this.request<KnowledgeBaseItem[]>("/api/knowledge-bases", {
          authenticated: true,
        }),
      Boolean(options?.forceRefresh),
    );
  }

  async getSessionSkillOptions(
    sessionId: number,
    options?: { forceRefresh?: boolean },
  ): Promise<SkillOptionItem[]> {
    return this.readCached(
      CACHE_KEYS.sessionSkills(sessionId),
      async () => {
        const data = await this.request<{ items?: SkillOptionItem[] }>(
          `/api/skills/session-options?sessionId=${sessionId}`,
          { authenticated: true },
        );
        return Array.isArray(data?.items) ? data.items : [];
      },
      Boolean(options?.forceRefresh),
    );
  }

  async updateSessionSkillBinding(
    sessionId: number,
    body: { skillId: number; versionId: number; enabled: boolean },
  ): Promise<void> {
    this.invalidateCachedReads([CACHE_KEYS.sessionSkills(sessionId)]);
    try {
      await this.request<unknown>(`/api/skills/sessions/${sessionId}`, {
        method: "PUT",
        body,
        authenticated: true,
      });
    } finally {
      this.invalidateCachedReads([CACHE_KEYS.sessionSkills(sessionId)]);
    }
  }

  async getSessionMcpTools(
    sessionId: number,
    options?: { forceRefresh?: boolean },
  ): Promise<McpSessionTool[]> {
    return this.readCached(
      CACHE_KEYS.sessionMcp(sessionId),
      async () => {
        const data = await this.request<McpSessionTool[]>(`/api/mcp/sessions/${sessionId}/tools`, {
          authenticated: true,
        });
        return Array.isArray(data) ? data : [];
      },
      Boolean(options?.forceRefresh),
    );
  }

  async getPersonalSettings(options?: { forceRefresh?: boolean }): Promise<PersonalSettings> {
    return this.readCached(
      CACHE_KEYS.personalSettings,
      () =>
        this.request<PersonalSettings>("/api/settings/personal", {
          authenticated: true,
        }),
      Boolean(options?.forceRefresh),
    );
  }

  async updatePersonalSettings(payload: PersonalSettingsUpdatePayload): Promise<PersonalSettings> {
    this.invalidatePersonalSettingsCache();
    try {
      return await this.request<PersonalSettings>("/api/settings/personal", {
        method: "PUT",
        authenticated: true,
        body: payload,
      });
    } finally {
      this.invalidatePersonalSettingsCache();
    }
  }

  private tryGetBridge(): DesktopBridge["api"] | undefined {
    return this.bridge ?? (typeof window !== "undefined" ? window.aichatDesktop?.api : undefined);
  }

  private getBridge(): DesktopBridge["api"] {
    const apiBridge = this.tryGetBridge();
    if (!apiBridge) {
      throw new DesktopApiError("桌面端 IPC 桥接不可用。");
    }
    return apiBridge;
  }

  private async uploadMultipart<T>(
    path: string,
    file: UploadFileInput,
    fields?: Record<string, string>,
  ): Promise<T> {
    const response = await this.getBridge().uploadMultipart<T>({
      profileId: this.profileId,
      endpoint: this.endpoint,
      path,
      fieldName: "file",
      file,
      fields,
      authenticated: true,
      allowInsecure: this.allowInsecure,
    });

    if (!response.ok) {
      if (
        response.code !== "AUTH_PASSWORD_INCORRECT" &&
        (response.unauthorized || response.status === 401)
      ) {
        this.clearCache();
        await this.onUnauthorized?.();
        throw new UnauthorizedApiError(response.message || undefined);
      }
      throw new DesktopApiError(response.message, response.status, response.code);
    }

    return response.data;
  }

  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const response = await this.getBridge().request<T>({
      profileId: this.profileId,
      endpoint: this.endpoint,
      path,
      method: options.method ?? "GET",
      body: options.body,
      authenticated: options.authenticated ?? false,
      allowInsecure: this.allowInsecure,
    });

    if (!response.ok) {
      if (
        response.code !== "AUTH_PASSWORD_INCORRECT" &&
        (response.unauthorized || response.status === 401)
      ) {
        if (options.authenticated) {
          this.clearCache();
          await this.onUnauthorized?.();
        }
        throw new UnauthorizedApiError(response.message || undefined);
      }
      throw new DesktopApiError(response.message, response.status, response.code);
    }

    return response.data;
  }
}

function createAbortError(): Error {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}
