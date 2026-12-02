import {
  createInFlightDeduper,
  createTtlCache,
  type InFlightDeduper,
  type TtlCache,
} from "@aichat/shared/cache-utils";
import { readSseStream } from "@aichat/shared/sse-reader";
import type {
  ApiResponse,
  AuthResponse,
  RefreshAuthResponse,
  RegisterResponse,
} from "@aichat/shared/api-contract";
import { parseSystemSettingsPayload } from "@aichat/shared/settings-codec";
import { isWebSearchScope } from "@aichat/shared/web-search-contract";

import type {
  AuthSession,
  MobileUser,
  RegisterResult,
  StoredAuthCredentials,
} from "./auth-types";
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

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;
const AUTH_REQUEST_TIMEOUT_MS = 10_000;
const PROACTIVE_REFRESH_WINDOW_MS = 60_000;
const FOREGROUND_REFRESH_WINDOW_MS = 120_000;
// 标题总结由后端调用 LLM（服务端上限 60s），不能被移动端通用请求超时截断。
const SUMMARIZE_TITLE_TIMEOUT_MS = 65_000;
const DEFAULT_DEVICE_NAME = "AIChat Mobile";
const DEFAULT_READ_CACHE_TTL_MS = 30_000;
const DEFAULT_READ_CACHE_MAX_ENTRIES = 64;

const CACHE_KEYS = {
  branding: "branding",
  personalSettings: "personal-settings",
  knowledgeBases: "knowledge-bases",
  sessionSkills: (sessionId: number) => `session-skills:${sessionId}`,
  sessionMcp: (sessionId: number) => `session-mcp:${sessionId}`,
} as const;

/**
 * 认证失败码分类（ADR-0054，与桌面端 api-proxy 保持同一套口径）。401/403 必须按 code 分类：
 * - ACCESS_TOKEN_ERROR_CODES：只有访问令牌本身失效才值得拿刷新令牌兼容刷新；
 * - TERMINAL_AUTH_ERROR_CODES：服务端已判定会话 / 刷新令牌 / 账号终态，直接终止，不刷新；
 * - BUSINESS_AUTH_ERROR_CODES：表单业务校验失败（改密、登录凭据错误），绝不触发全局登出；
 * - ACCOUNT_STATE_ERROR_CODES：账号禁用（403）/ 待审批（423），与 401 同等按终态处理；
 * - 未识别结构码：原样业务透出，不刷新也不销毁（刷新失败会遮蔽真正的业务错误）；
 * - 无 code：双令牌会话允许一次兼容刷新；无刷新凭据的旧单令牌服务器沿用「401 即失效」。
 */
const ACCESS_TOKEN_ERROR_CODES = new Set([
  "AUTH_TOKEN_EXPIRED",
  "AUTH_TOKEN_INVALID",
  "AUTH_TOKEN_MISSING",
]);
const TERMINAL_AUTH_ERROR_CODES = new Set([
  "AUTH_REFRESH_EXPIRED",
  "AUTH_REFRESH_INVALID",
  "AUTH_SESSION_REVOKED",
  "AUTH_ACCOUNT_DISABLED",
  "AUTH_ACCOUNT_PENDING",
]);
const BUSINESS_AUTH_ERROR_CODES = new Set([
  "AUTH_PASSWORD_INCORRECT",
  "AUTH_INVALID_CREDENTIALS",
]);
const ACCOUNT_STATE_ERROR_CODES = new Set(["AUTH_ACCOUNT_DISABLED", "AUTH_ACCOUNT_PENDING"]);

function readErrorCode(body: ApiResponse<unknown> | null): string | undefined {
  return body && typeof body.code === "string" ? body.code : undefined;
}

function isAccessTokenErrorCode(code: string | undefined): boolean {
  return typeof code === "string" && ACCESS_TOKEN_ERROR_CODES.has(code);
}

function isTerminalAuthErrorCode(code: string | undefined): boolean {
  return typeof code === "string" && TERMINAL_AUTH_ERROR_CODES.has(code);
}

function isTerminalAccountErrorCode(code: string | undefined): boolean {
  return typeof code === "string" && ACCOUNT_STATE_ERROR_CODES.has(code);
}

/**
 * 凭据库里的会话已经换成别的设备会话（退出后换号登录）时，不能拿新会话令牌重放旧请求，
 * 也不能因此销毁新会话；缺任一 sessionId（旧服务器）时视为同一会话，保留兼容。
 */
function isForeignSession(
  expected: string | null | undefined,
  actual: string | null | undefined,
): boolean {
  if (!expected || !actual) {
    return false;
  }
  return expected !== actual;
}

export type UnauthorizedInfo = {
  reason?: string;
  message?: string;
  failedRefreshToken?: string | null;
};

export type RefreshOutcome =
  | { status: "refreshed"; credentials: StoredAuthCredentials }
  | { status: "superseded"; message: string }
  | { status: "no_refresh_token" }
  | { status: "transient_error"; message: string }
  | { status: "terminal_unauthorized"; message: string; reason?: string };

export type ApiClientOptions = {
  endpoint: string;
  deviceName?: string;
  requestTimeoutMs?: number;
  authTimeoutMs?: number;
  cacheTtlMs?: number;
  cacheNow?: () => number;
  getToken?: () => string | null;
  getCredentials?: () => StoredAuthCredentials | null;
  /**
   * 刷新成功后由持久化层决定是否提交。第二个参数是本次刷新发起时的源凭据，
   * 用于防止旧回包在“同档案已换号”后用新凭据当 CAS 基准写回；返回 false 表示未提交。
   */
  onCredentialsRefreshed?: (
    next: StoredAuthCredentials,
    expected: StoredAuthCredentials,
  ) => void | boolean | Promise<void | boolean>;
  onUnauthorized?: (
    failedToken: string,
    info?: UnauthorizedInfo,
  ) => void | Promise<void>;
};

type RequestOptions = {
  body?: unknown;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  authenticated?: boolean;
  headers?: Record<string, string>;
  timeoutMs?: number;
  skipRefresh?: boolean;
  skipUnauthorizedCallback?: boolean;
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

function isExpiringWithinMs(
  expiresAt: string | null | undefined,
  thresholdMs: number,
): boolean {
  if (!expiresAt) return false;
  const ts = Date.parse(expiresAt);
  if (!Number.isFinite(ts)) return false;
  return ts - Date.now() <= thresholdMs;
}

function createTimedSignal(timeoutMs: number, externalSignal?: AbortSignal) {
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort();
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort();
        }, timeoutMs)
      : null;

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup: () => {
      if (timer != null) {
        clearTimeout(timer);
      }
      if (externalSignal) {
        externalSignal.removeEventListener("abort", onExternalAbort);
      }
    },
  };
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
    readonly code?: string,
  ) {
    super(message);
    this.name = "MobileApiError";
  }
}

export class UnauthorizedApiError extends MobileApiError {
  constructor(message = "登录状态已失效，请重新登录。", code?: string) {
    super(message, 401, code);
    this.name = "UnauthorizedApiError";
  }
}

export class MobileApiClient {
  private readonly endpoint: string;
  private readonly deviceName: string;
  private readonly requestTimeoutMs: number;
  private readonly authTimeoutMs: number;
  private readonly getToken?: () => string | null;
  private readonly getCredentials?: () => StoredAuthCredentials | null;
  private readonly onCredentialsRefreshed?: ApiClientOptions["onCredentialsRefreshed"];
  private readonly onUnauthorized?: (
    failedToken: string,
    info?: UnauthorizedInfo,
  ) => void | Promise<void>;
  /** 单飞刷新按「发起时的 accessToken」分槽：换号后的新会话不能复用旧会话的在飞刷新。 */
  private readonly refreshInFlight = new Map<string, Promise<RefreshOutcome>>();
  private readonly readCache: TtlCache<string, unknown>;
  private readonly inFlight: InFlightDeduper<string, unknown>;
  /**
   * 缓存代际：清缓存与单 key 失效都会推进。变更前发起的在途读既不能回填旧值，
   * 也不会被变更后的新读请求并入（去重键带代际）。只是个计数器，不随 key 增长。
   */
  private cacheEpoch = 0;

  constructor(options: ApiClientOptions) {
    this.endpoint = options.endpoint.replace(/\/+$/, "");
    this.deviceName = options.deviceName?.trim() || DEFAULT_DEVICE_NAME;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.authTimeoutMs = options.authTimeoutMs ?? AUTH_REQUEST_TIMEOUT_MS;
    this.getToken = options.getToken;
    this.getCredentials = options.getCredentials;
    this.onCredentialsRefreshed = options.onCredentialsRefreshed;
    this.onUnauthorized = options.onUnauthorized;
    this.readCache = createTtlCache<string, unknown>({
      ttlMs: options.cacheTtlMs ?? DEFAULT_READ_CACHE_TTL_MS,
      maxEntries: DEFAULT_READ_CACHE_MAX_ENTRIES,
      now: options.cacheNow,
    });
    this.inFlight = createInFlightDeduper<string, unknown>();
  }

  getEndpoint() {
    return this.endpoint;
  }

  getAuthToken(): string | null {
    return this.getCurrentCredentials()?.accessToken ?? null;
  }

  clearCache(): void {
    this.cacheEpoch += 1;
    this.readCache.clear();
    this.inFlight.clear();
  }

  invalidateBrandingCache(): void {
    this.invalidateKey(CACHE_KEYS.branding);
  }

  invalidateKnowledgeBasesCache(): void {
    this.invalidateKey(CACHE_KEYS.knowledgeBases);
  }

  invalidatePersonalSettingsCache(): void {
    this.invalidateKey(CACHE_KEYS.personalSettings);
  }

  invalidateSessionCache(sessionId: number): void {
    this.invalidateKey(CACHE_KEYS.sessionSkills(sessionId));
    this.invalidateKey(CACHE_KEYS.sessionMcp(sessionId));
  }

  /**
   * 让单个 key 失效：删除它的缓存并推进代际。
   *
   * 推进全局代际即可满足两件事——写入前发起的在途读不能把旧值写回、写入后的新读不会被并入旧请求；
   * 代价只是失效瞬间其他 key 的在途读不再回填（下次读取重新拉取），因此不需要按 key 记录状态。
   */
  private invalidateKey(key: string): void {
    this.readCache.delete(key);
    this.cacheEpoch += 1;
  }

  private async readCached<T>(
    key: string,
    loader: () => Promise<T>,
    forceRefresh = false,
  ): Promise<T> {
    if (forceRefresh) {
      // 当前代际已有在途读时与它合并（同样是网络结果，绝不算读缓存，保留普通读取去重）；
      // 否则推进代际，避免并入失效之前发起的旧读。
      if (!this.inFlight.has(`${this.cacheEpoch}:${key}`)) {
        this.invalidateKey(key);
      }
    } else {
      const cached = this.readCache.get(key) as T | undefined;
      if (cached !== undefined) {
        return cached;
      }
    }

    const capturedEpoch = this.cacheEpoch;
    return (await this.inFlight.run(`${capturedEpoch}:${key}`, async () => {
      const value = await loader();
      if (this.cacheEpoch === capturedEpoch) {
        this.readCache.set(key, value);
      }
      return value;
    })) as T;
  }

  private async notifyUnauthorized(
    failedToken: string,
    info?: UnauthorizedInfo,
  ): Promise<void> {
    this.clearCache();
    await this.onUnauthorized?.(failedToken, info);
  }

  private getCurrentCredentials(): StoredAuthCredentials | null {
    const creds = this.getCredentials?.();
    if (creds && creds.accessToken) {
      return creds;
    }
    const token = this.getToken?.() ?? null;
    if (!token) {
      return null;
    }
    return { accessToken: token, refreshToken: null };
  }

  private buildClientIdentityHeaders(): Record<string, string> {
    return {
      "X-Client-Type": "mobile",
      "X-Device-Name": this.deviceName,
    };
  }

  /**
   * 单飞刷新锁：并发 401 或前台恢复同时触发时，仅向 `/api/auth/refresh` 发一次请求。
   * 仅在服务端返回有效 JSON 的 401/403 时判定为终端失效并触发 onUnauthorized；
   * 断网、超时、5xx 或代理 HTML 响应均返回 transient_error，绝不清掉已保存凭证。
   */
  async refreshSession(triggerAccessToken?: string): Promise<RefreshOutcome> {
    const current = this.getCurrentCredentials();
    if (!current?.refreshToken) {
      return { status: "no_refresh_token" };
    }
    if (triggerAccessToken && current.accessToken !== triggerAccessToken) {
      return { status: "refreshed", credentials: current };
    }
    const flightKey = current.accessToken;
    const inFlight = this.refreshInFlight.get(flightKey);
    if (inFlight) {
      return inFlight;
    }

    const promise = this.executeRefresh(current).finally(() => {
      if (this.refreshInFlight.get(flightKey) === promise) {
        this.refreshInFlight.delete(flightKey);
      }
    });
    this.refreshInFlight.set(flightKey, promise);
    return promise;
  }

  /**
   * 回到前台时静默保活：若存在 refreshToken 且 accessToken 距过期不足 120s（或已过期），
   * 提前刷新；瞬态网络故障静默返回 false，不打断用户。
   */
  async ensureFreshSession(): Promise<boolean> {
    const current = this.getCurrentCredentials();
    if (!current?.refreshToken) {
      return false;
    }
    if (!isExpiringWithinMs(current.accessExpiresAt, FOREGROUND_REFRESH_WINDOW_MS)) {
      return false;
    }
    const outcome = await this.refreshSession(current.accessToken);
    return outcome.status === "refreshed";
  }

  private async executeRefresh(current: StoredAuthCredentials): Promise<RefreshOutcome> {
    const timed = createTimedSignal(this.authTimeoutMs);
    let response: Response;
    try {
      response = await fetch(`${this.endpoint}/api/auth/refresh`, {
        method: "POST",
        headers: {
          Accept: "application/json",
          "Content-Type": "application/json",
          ...this.buildClientIdentityHeaders(),
        },
        body: JSON.stringify({ refreshToken: current.refreshToken }),
        signal: timed.signal,
      });
    } catch {
      return {
        status: "transient_error",
        message: timed.didTimeout()
          ? "刷新登录状态超时，请检查网络后重试。"
          : "无法连接服务端刷新登录状态，请检查网络后重试。",
      };
    } finally {
      timed.cleanup();
    }

    const body = await readJsonObject<ApiResponse<RefreshAuthResponse>>(response);
    if (!body) {
      // 门户劫持 / 代理 HTML 页面：视为瞬态网络/代理异常，保留凭证。
      return {
        status: "transient_error",
        message: "服务端或网络代理响应异常，请检查网络后重试。",
      };
    }

    // 只有服务端明确给出的终态码才销毁凭证：刷新令牌失效 / 重放吊销 / 账号终态。
    // 无结构码或未识别码的 401/403（网关、代理、未知业务）保留凭证，按瞬态失败重试。
    if (response.status === 401 || response.status === 403 || response.status === 423) {
      const reason = readErrorCode(body);
      if (!reason || !TERMINAL_AUTH_ERROR_CODES.has(reason)) {
        return {
          status: "transient_error",
          message: body.error ?? `刷新登录失败，服务端返回 ${response.status}。`,
        };
      }
      const message = body.error ?? body.message ?? "登录状态已过期，请重新登录。";
      await this.notifyUnauthorized(current.accessToken, {
        reason,
        message,
        failedRefreshToken: current.refreshToken ?? null,
      });
      return { status: "terminal_unauthorized", message, reason };
    }

    if (!response.ok || body.success === false || !body.data?.token) {
      return {
        status: "transient_error",
        message: body.error ?? `刷新登录失败，服务端返回 ${response.status}。`,
      };
    }

    const nextRefreshToken =
      typeof body.data.refreshToken === "string" && body.data.refreshToken.length > 0
        ? body.data.refreshToken
        : (current.refreshToken ?? null);

    const merged: StoredAuthCredentials = {
      accessToken: body.data.token,
      refreshToken: nextRefreshToken,
      accessExpiresAt: body.data.accessExpiresAt ?? current.accessExpiresAt ?? null,
      refreshExpiresAt: body.data.refreshExpiresAt ?? current.refreshExpiresAt ?? null,
      sessionId: body.data.sessionId ?? current.sessionId ?? null,
    };

    const applied = await this.onCredentialsRefreshed?.(merged, current);
    if (applied === false) {
      // 发起刷新的源凭据已被同档案的新登录/登出替换：旧结果不得写盘，也不得返回给调用方重放。
      this.clearCache();
      return { status: "superseded", message: "登录状态已更新，请重试。" };
    }
    return { status: "refreshed", credentials: merged };
  }

  /**
   * 取本次请求要用的令牌，并快照它的 sessionId：401 时用它判断“凭据是否已换成别的设备会话”，
   * 避免退出换号后用新会话令牌重放旧请求。
   */
  private async prepareAuthenticatedCredentials(
    skipRefresh = false,
  ): Promise<{ token: string; sessionId: string | null }> {
    const current = this.getCurrentCredentials();
    if (!current?.accessToken) {
      throw new UnauthorizedApiError();
    }

    if (
      !skipRefresh &&
      current.refreshToken &&
      isExpiringWithinMs(current.accessExpiresAt, PROACTIVE_REFRESH_WINDOW_MS)
    ) {
      const outcome = await this.refreshSession(current.accessToken);
      if (outcome.status === "refreshed") {
        return {
          token: outcome.credentials.accessToken,
          sessionId: outcome.credentials.sessionId ?? null,
        };
      }
      if (outcome.status === "terminal_unauthorized") {
        throw new UnauthorizedApiError(outcome.message, outcome.reason);
      }
      if (outcome.status === "superseded") {
        // 主动刷新期间同档案已换号：本次请求属于旧会话，不能拿新凭据继续。
        throw new MobileApiError(outcome.message);
      }
      if (outcome.status === "transient_error") {
        // 已彻底过期则直接报瞬态错误（保留凭证），避免发注定 401 的请求；
        // 若距过期还有缓冲时间，仍可继续用现有 accessToken 尝试本次请求。
        if (isExpiringWithinMs(current.accessExpiresAt, 0)) {
          throw new MobileApiError(outcome.message);
        }
      }
    }

    return { token: current.accessToken, sessionId: current.sessionId ?? null };
  }

  /**
   * 统一处理受认证请求返回的 401（与桌面端 api-proxy 同一套 code 分类）：
   * - 非 JSON 响应（Wi-Fi 认证页 / 代理 HTML 401）：瞬态网络异常，绝不清空凭证；
   * - 业务码：只透出业务错误，不刷新、不登出；
   * - 已知终态（会话撤销 / 刷新令牌失效 / 账号态）：首次即终止，不浪费一次刷新；
   * - 未知结构码：原样业务透出，不刷新（刷新失败会遮蔽真正的业务错误）；
   * - access 三码或无 code：持有双令牌时兼容刷新一次，成功后返回新 token 与 sessionId；
   * - 无刷新凭据的旧单令牌服务器：保留「401 即失效」兼容边界。
   */
  private async resolveAuthenticated401(
    used: { token: string; sessionId: string | null },
    body: ApiResponse<unknown> | null,
    alreadyRetried: boolean,
    skipRefresh = false,
  ): Promise<{ token: string; sessionId: string | null }> {
    if (!body) {
      throw new MobileApiError("网络代理或网关认证异常，请检查网络连接后重试。");
    }

    const code = readErrorCode(body);
    const message = body.error ?? body.message;

    // 业务校验失败（改密当前密码错误、登录凭据错误）只透出业务错误，绝不触发登出。
    if (code && BUSINESS_AUTH_ERROR_CODES.has(code)) {
      throw new MobileApiError(message ?? "请求校验未通过。", 401, code);
    }

    const liveRefreshToken = this.getCurrentCredentials()?.refreshToken ?? null;
    const accessTokenFailure = isAccessTokenErrorCode(code);

    // 重放后仍 401：只有服务端明确给出认证终态码才销毁凭证；
    // 未知结构码与无码（网关 / 代理）保留刚刷新成功的凭证。
    if (alreadyRetried) {
      if (code && (accessTokenFailure || isTerminalAuthErrorCode(code))) {
        await this.notifyUnauthorized(used.token, {
          reason: code,
          message,
          failedRefreshToken: liveRefreshToken,
        });
        throw new UnauthorizedApiError(message, code);
      }
      throw new MobileApiError(
        message ?? "服务端返回了无法识别的未授权响应，请检查网络后重试。",
        401,
        code,
      );
    }

    // 首次已知终态：直接终止，不刷新（会话已撤销 / 刷新令牌已失效 / 账号已终态）。
    if (isTerminalAuthErrorCode(code)) {
      await this.notifyUnauthorized(used.token, {
        reason: code,
        message,
        failedRefreshToken: liveRefreshToken,
      });
      throw new UnauthorizedApiError(message, code);
    }

    // 未知结构码：原样业务透出，不刷新、不销毁。
    if (code && !accessTokenFailure) {
      throw new MobileApiError(message ?? "请求未被授权。", 401, code);
    }

    // 无刷新凭据：升级前的单 token 旧服务器。保留既有「401 即失效」兼容边界。
    if (skipRefresh || !liveRefreshToken) {
      await this.notifyUnauthorized(used.token, {
        reason: code,
        message,
      });
      throw new UnauthorizedApiError(message, code);
    }

    const outcome = await this.refreshSession(used.token);
    if (outcome.status === "refreshed") {
      if (isForeignSession(used.sessionId, outcome.credentials.sessionId)) {
        // 退出换号后凭据已属于另一个设备会话：不重放旧请求，也不销毁新会话。
        this.clearCache();
        throw new MobileApiError(message ?? "登录状态已更新，请重试。", 401, code);
      }
      return {
        token: outcome.credentials.accessToken,
        sessionId: outcome.credentials.sessionId ?? null,
      };
    }
    if (outcome.status === "transient_error") {
      throw new MobileApiError(outcome.message);
    }
    if (outcome.status === "terminal_unauthorized") {
      throw new UnauthorizedApiError(outcome.message, outcome.reason);
    }
    if (outcome.status === "superseded") {
      // 旧会话的刷新结果已被判为过期（同档案已换号/登出）：不重放、不销毁新会话。
      this.clearCache();
      throw new MobileApiError(outcome.message, 401, code);
    }
    // no_refresh_token：并发清理后凭据已被移除，按旧服务器失效边界处理。
    await this.notifyUnauthorized(used.token, {
      reason: code,
      message,
    });
    throw new UnauthorizedApiError(message, code);
  }

  /**
   * 已认证响应返回账号终态（403 禁用 / 423 待审批）时统一按登出处理。
   * 返回 null 表示不是账号终态，调用方继续走原有业务错误分支；
   * 其余 403 / 423（管理员权限、网关、业务拒绝）绝不销毁凭证。
   */
  private async rejectTerminalAccountState(
    usedToken: string,
    body: ApiResponse<unknown> | null,
    skipUnauthorizedCallback = false,
  ): Promise<UnauthorizedApiError | null> {
    const code = readErrorCode(body);
    if (!isTerminalAccountErrorCode(code)) {
      return null;
    }
    const message = body?.error ?? body?.message;
    if (!skipUnauthorizedCallback) {
      await this.notifyUnauthorized(usedToken, {
        reason: code,
        message,
        failedRefreshToken: this.getCurrentCredentials()?.refreshToken ?? null,
      });
    }
    return new UnauthorizedApiError(message, code);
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
          throw new MobileApiError("服务端返回了无效的品牌配置。");
        }
        return branding;
      },
      Boolean(options?.forceRefresh),
    );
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
    this.clearCache();
    const payload = await this.request<AuthResponse>("/api/auth/login", {
      method: "POST",
      headers: this.buildClientIdentityHeaders(),
      body: { username, password },
    });

    if (!payload?.user || !payload?.token) {
      throw new MobileApiError("登录响应缺少认证信息，请稍后重试。");
    }

    this.clearCache();
    return {
      user: payload.user,
      token: payload.token,
      refreshToken: payload.refreshToken ?? null,
      accessExpiresAt: payload.accessExpiresAt ?? null,
      refreshExpiresAt: payload.refreshExpiresAt ?? null,
      sessionId: payload.sessionId ?? null,
    };
  }

  async register(username: string, password: string): Promise<RegisterResult> {
    this.clearCache();
    const payload = await this.request<RegisterResponse>("/api/auth/register", {
      method: "POST",
      headers: this.buildClientIdentityHeaders(),
      body: { username, password },
    });

    if (!payload?.user) {
      throw new MobileApiError("注册响应缺少用户信息，请稍后重试。");
    }

    if (payload.token) {
      this.clearCache();
      return {
        kind: "signed-in",
        session: {
          user: payload.user,
          token: payload.token,
          refreshToken: payload.refreshToken ?? null,
          accessExpiresAt: payload.accessExpiresAt ?? null,
          refreshExpiresAt: payload.refreshExpiresAt ?? null,
          sessionId: payload.sessionId ?? null,
        },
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
      timeoutMs: this.authTimeoutMs,
    });

    if (!user) {
      throw new MobileApiError("无法读取当前用户信息。");
    }

    return user;
  }

  async logout(): Promise<void> {
    const creds = this.getCurrentCredentials();
    const body = creds?.refreshToken ? { refreshToken: creds.refreshToken } : undefined;
    try {
      await this.request<void>("/api/auth/logout", {
        method: "POST",
        authenticated: Boolean(creds?.accessToken),
        body,
        timeoutMs: this.authTimeoutMs,
        skipRefresh: true,
        skipUnauthorizedCallback: true,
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

  async switchSessionModel(sessionId: number, payload: SwitchSessionModelPayload): Promise<ChatSession> {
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
      throw new MobileApiError("未能读取该消息的过程详情，请刷新后重试。");
    }
    return data.message;
  }

  async summarizeSessionTitle(sessionId: number, content: string): Promise<{ title: string }> {
    return this.request<{ title: string }>(`/api/chat/sessions/${sessionId}/summarize-title`, {
      method: "POST",
      authenticated: true,
      timeoutMs: SUMMARIZE_TITLE_TIMEOUT_MS,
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
    let auth = await this.prepareAuthenticatedCredentials();
    let response: Response | null = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await fetch(`${this.endpoint}/api/chat/stream`, {
          method: "POST",
          headers: {
            Accept: "text/event-stream",
            Authorization: `Bearer ${auth.token}`,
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

      if (response.status === 401 || response.status === 403 || response.status === 423) {
        const body = await readJsonObject<ApiResponse>(response);
        if (response.status === 401) {
          auth = await this.resolveAuthenticated401(auth, body, attempt > 0);
          if (options.signal?.aborted) {
            throw createAbortError();
          }
          continue;
        }
        const terminalError = await this.rejectTerminalAccountState(auth.token, body);
        if (terminalError) {
          throw terminalError;
        }
        throw new MobileApiError(
          body?.error ?? `发送失败，服务端返回 ${response.status}。`,
          response.status,
          readErrorCode(body),
        );
      }

      break;
    }

    if (!response) {
      throw new MobileApiError("无法连接服务端，请确认网络和服务端地址。");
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
    signal?: AbortSignal,
  ): Promise<T> {
    let auth = await this.prepareAuthenticatedCredentials();

    for (let attempt = 0; attempt < 2; attempt += 1) {
      let response: Response;
      try {
        response = await fetch(`${this.endpoint}${path}`, {
          method: "POST",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${auth.token}`,
          },
          body: formData,
          signal,
        });
      } catch (error) {
        if (isAbortError(error)) {
          throw error;
        }
        throw new MobileApiError(networkErrorMessage);
      }

      const body = await readJsonObject<ApiResponse<T>>(response);

      if (response.status === 401) {
        auth = await this.resolveAuthenticated401(auth, body, attempt > 0);
        if (signal?.aborted) {
          throw createAbortError();
        }
        continue;
      }

      const terminalError = await this.rejectTerminalAccountState(auth.token, body);
      if (terminalError) {
        throw terminalError;
      }

      if (!response.ok || body?.success === false || !body?.data) {
        throw new MobileApiError(
          body?.error ?? `${fallbackErrorPrefix}（${response.status}）。`,
          response.status,
          typeof body?.code === "string" ? body.code : undefined,
        );
      }

      return body.data;
    }

    throw new UnauthorizedApiError();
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
    const cacheKey = CACHE_KEYS.sessionSkills(sessionId);
    this.invalidateKey(cacheKey);
    try {
      await this.request<unknown>(`/api/skills/sessions/${sessionId}`, {
        method: "PUT",
        body,
        authenticated: true,
      });
    } finally {
      this.invalidateKey(cacheKey);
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

  private async request<T>(path: string, options: RequestOptions = {}): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;
    let auth = options.authenticated
      ? await this.prepareAuthenticatedCredentials(options.skipRefresh)
      : null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headers: Record<string, string> = {
        Accept: "application/json",
        ...(options.headers ?? {}),
      };

      if (options.body !== undefined) {
        headers["Content-Type"] = "application/json";
      }

      if (options.authenticated && auth) {
        headers.Authorization = `Bearer ${auth.token}`;
      }

      const timed = createTimedSignal(timeoutMs);
      let response: Response;
      try {
        response = await fetch(`${this.endpoint}${path}`, {
          method: options.method ?? "GET",
          headers,
          body: options.body === undefined ? undefined : JSON.stringify(options.body),
          signal: timed.signal,
        });
      } catch {
        throw new MobileApiError(
          timed.didTimeout()
            ? "请求超时，请检查网络和服务端地址。"
            : "无法连接服务端，请确认网络和服务端地址。",
        );
      } finally {
        timed.cleanup();
      }

      const body = await readJsonObject<ApiResponse<T>>(response);

      if (response.status === 401) {
        if (!options.authenticated || !auth) {
          throw new UnauthorizedApiError(
            body?.error,
            typeof body?.code === "string" ? body.code : undefined,
          );
        }
        if (options.skipUnauthorizedCallback) {
          throw new UnauthorizedApiError(
            body?.error,
            typeof body?.code === "string" ? body.code : undefined,
          );
        }
        auth = await this.resolveAuthenticated401(
          auth,
          body,
          attempt > 0,
          options.skipRefresh,
        );
        continue;
      }

      // 未认证请求（登录 / 注册）返回账号终态属于表单业务错误，不触发全局登出。
      if (options.authenticated && auth) {
        const terminalError = await this.rejectTerminalAccountState(
          auth.token,
          body,
          options.skipUnauthorizedCallback,
        );
        if (terminalError) {
          throw terminalError;
        }
      }

      if (!response.ok || body?.success === false) {
        throw new MobileApiError(
          body?.error ?? `请求失败，服务端返回 ${response.status}。`,
          response.status,
          typeof body?.code === "string" ? body.code : undefined,
        );
      }

      return body?.data as T;
    }

    throw new UnauthorizedApiError();
  }
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

function createAbortError() {
  const error = new Error("Aborted");
  error.name = "AbortError";
  return error;
}

async function readJsonObject<T>(response: Response): Promise<T | null> {
  try {
    const parsed = (await response.json()) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as T;
    }
    return null;
  } catch {
    return null;
  }
}

async function readErrorMessage(response: Response) {
  const body = await readJsonObject<ApiResponse>(response);
  return body?.error ?? body?.message ?? null;
}
