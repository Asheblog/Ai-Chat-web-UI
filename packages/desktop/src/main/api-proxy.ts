import { readFile, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fetchSearchImage } from "./search-image-media";
import { splitSseLines } from "@aichat/shared/sse-reader";
import type {
  AuthUnauthorizedEvent,
  AuthUnauthorizedReason,
  EnsureFreshSessionResult,
  ProxyRequest,
  ProxyResponse,
  ProxyStreamEvent,
  ProxyStreamStartRequest,
  ProxyUploadFile,
  ProxyUploadRequest,
} from "../shared/ipc-contract";
import type { ServerProfile } from "../shared/types";
import {
  captureAuthCredential,
  resolveAuthRoute,
  type AuthRouteKind,
  type CapturedAuthCredential,
} from "./auth-credential";
import { isCertificateError, isLoopbackHost, parseServerEndpoint } from "./connection";
import {
  TokenEncryptionUnavailableError,
  type CredentialStatusResult,
  type StoredAuthCredentials,
  type TokenStore,
} from "./token-store";

const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const REFRESH_REQUEST_TIMEOUT_MS = 15000;
const ENSURE_FRESH_LEEWAY_MS = 120_000;
const INLINE_PROACTIVE_REFRESH_LEEWAY_MS = 60_000;
const MAX_MEDIA_REDIRECTS = 5;
const MAX_MULTIPART_FILE_BYTES = 100 * 1024 * 1024;
const MAX_BINARY_RESPONSE_BYTES = 50 * 1024 * 1024;
const MAX_DEVICE_NAME_LENGTH = 120;

async function readBinaryResponse(response: Response): Promise<Uint8Array | null> {
  const body = response.body;
  if (!body) return new Uint8Array(0);

  if (Number(response.headers.get("content-length")) > MAX_BINARY_RESPONSE_BYTES) {
    void body.cancel().catch(() => undefined);
    return null;
  }

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > MAX_BINARY_RESPONSE_BYTES) {
        void reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return bytes;
}

/** 表单业务校验失败（改密当前密码错误、登录凭据错误）：绝不触发刷新，也不触发全局登出。 */
const BUSINESS_AUTH_ERROR_CODES = new Set<string>([
  "AUTH_PASSWORD_INCORRECT",
  "AUTH_INVALID_CREDENTIALS",
]);

/**
 * 刷新入口只有这些码才是终态（与后端 TERMINAL_REFRESH_COOKIE_CODES、移动端一致）。
 * 网关/代理/无结构码或未知码的 401/403/423 只能按可重试处理，不能销毁凭据。
 */
const TERMINAL_REFRESH_ERROR_CODES = new Set<string>([
  "AUTH_REFRESH_EXPIRED",
  "AUTH_REFRESH_INVALID",
  "AUTH_SESSION_REVOKED",
  "AUTH_ACCOUNT_DISABLED",
  "AUTH_ACCOUNT_PENDING",
]);

/** 只有访问令牌本身的问题才值得拿刷新令牌重试；缺码时允许一次兼容刷新（旧后端/网关）。 */
const ACCESS_TOKEN_ERROR_CODES = new Set<string>([
  "AUTH_TOKEN_EXPIRED",
  "AUTH_TOKEN_INVALID",
  "AUTH_TOKEN_MISSING",
]);

/**
 * 只有这些错误码代表服务端会话真正失效（与后端 TERMINAL_REFRESH_COOKIE_CODES 对齐）。
 * 其它 401/403（业务规则、网关、代理）必须原样透出，不得销毁本机凭据。
 */
const TERMINAL_SESSION_ERROR_CODES = new Set<string>([
  "AUTH_TOKEN_EXPIRED",
  "AUTH_TOKEN_INVALID",
  "AUTH_TOKEN_MISSING",
  "AUTH_REFRESH_EXPIRED",
  "AUTH_REFRESH_INVALID",
  "AUTH_SESSION_REVOKED",
  "AUTH_ACCOUNT_DISABLED",
  "AUTH_ACCOUNT_PENDING",
]);

/** 账号禁用/待审由中间件返回 403/423（不是 401），同样属于终态。 */
const TERMINAL_ACCOUNT_STATE_CODES = new Set<string>([
  "AUTH_ACCOUNT_DISABLED",
  "AUTH_ACCOUNT_PENDING",
]);

export type ApiProxyTokenStore = Pick<TokenStore, "getToken" | "clearTokenIfCurrent" | "setToken"> &
  Partial<
    Pick<
      TokenStore,
      | "getCredentials"
      | "getCredentialStatus"
      | "setCredentials"
      | "updateCredentialsIfCurrent"
      | "clearCredentialsIfCurrent"
    >
  >;

export interface ApiProxyDeps {
  fetch?: typeof globalThis.fetch;
  tokenStore: ApiProxyTokenStore;
  getProfile?: (profileId: string) => Promise<ServerProfile | null> | ServerProfile | null;
  onUnauthorized?: (event: AuthUnauthorizedEvent) => void;
  onCredentialStored?: (event: { profileId: string }) => void;
  onStreamEvent?: (event: ProxyStreamEvent) => void;
  isApprovedFilePath?: (filePath: string) => boolean;
  deviceName?: string;
  now?: () => number;
}

export type MediaFetchResult =
  | {
      ok: true;
      response: Response;
      finalUrl: string;
    }
  | {
      ok: false;
      status: number;
      message: string;
      unauthorized?: boolean;
    };

export type MediaHeadersInit = ConstructorParameters<typeof Headers>[0];

export interface ApiProxy {
  request<T = unknown>(req: ProxyRequest): Promise<ProxyResponse<T>>;
  uploadMultipart<T = unknown>(req: ProxyUploadRequest): Promise<ProxyResponse<T>>;
  streamStart(
    req: ProxyStreamStartRequest,
  ): Promise<
    | { ok: true }
    | { ok: false; status: number | null; message: string; unauthorized?: boolean; code?: string }
  >;
  streamAbort(streamId: string): void;
  abortAllStreams(): void;
  ensureFreshSession(profileId: string): Promise<EnsureFreshSessionResult>;
  fetchMedia(params: {
    profileId: string;
    endpoint?: string;
    rawUrl: string;
    method?: string;
    headers?: MediaHeadersInit;
    signal?: AbortSignal;
  }): Promise<MediaFetchResult>;
  handleMediaProtocol(request: {
    url: string;
    method?: string;
    headers?: MediaHeadersInit;
    signal?: AbortSignal;
  }): Promise<Response>;
  activeStreamCount(): number;
}

type RefreshAttemptResult =
  | { status: "refreshed"; accessToken: string; sessionId?: string | null }
  | { status: "no_refresh_token" }
  | { status: "transient_error"; message: string; httpStatus: number | null }
  | {
      status: "terminal_unauthorized";
      reason: AuthUnauthorizedReason;
      message: string;
      cleared: boolean;
    };

type ValidatedTarget =
  | {
      ok: true;
      endpoint: string;
      origin: string;
      targetUrl: string;
      authRoute: AuthRouteKind | null;
      /** 登录/注册/刷新路由必须绑定已保存档案；凭据只允许写入该档案。 */
      credentialRoute: boolean;
    }
  | {
      ok: false;
      message: string;
    };

function buildDesktopDeviceName(): string {
  let rawHost = "";
  try {
    rawHost = os.hostname();
  } catch {
    rawHost = "";
  }
  // Keep printable ASCII only so fetch Headers.set never rejects ByteString values.
  const safeHost = rawHost
    .replace(/[^\x20-\x7e]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  const label = safeHost
    ? `Desktop (${process.platform} / ${safeHost})`
    : `Desktop (${process.platform})`;
  return label.slice(0, MAX_DEVICE_NAME_LENGTH);
}

function sanitizeHeaderValue(value: string): string {
  const cleaned = value
    .replace(/[^\x20-\x7e]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return (cleaned || `Desktop (${process.platform})`).slice(0, MAX_DEVICE_NAME_LENGTH);
}

async function validateProxyTarget(
  params: {
    profileId: string;
    endpoint: string;
    path: string;
    allowInsecure?: boolean;
    authenticated?: boolean;
  },
  getProfile?: ApiProxyDeps["getProfile"],
): Promise<ValidatedTarget> {
  const parsedEndpoint = parseServerEndpoint(params.endpoint);
  if (!parsedEndpoint.ok) {
    return { ok: false, message: parsedEndpoint.message };
  }

  let profile: ServerProfile | null = null;
  if (params.profileId && getProfile) {
    try {
      profile = await getProfile(params.profileId);
    } catch {
      return { ok: false, message: "暂时无法读取本机服务器配置，请稍后重试。" };
    }
  }
  if (params.authenticated === true && !profile) {
    return { ok: false, message: "找不到已保存的服务器配置，无法发送需要登录的请求。" };
  }
  if (profile) {
    const parsedProfile = parseServerEndpoint(profile.endpoint);
    if (!parsedProfile.ok || parsedProfile.endpoint !== parsedEndpoint.endpoint) {
      return { ok: false, message: "请求地址与已保存的服务器配置不匹配。" };
    }
  }

  if (
    typeof params.path !== "string" ||
    !params.path.startsWith("/") ||
    params.path.startsWith("//") ||
    /[\r\n\\]/.test(params.path)
  ) {
    return { ok: false, message: "非法的 API 请求路径。" };
  }

  const targetUrl = `${parsedEndpoint.endpoint}${params.path}`;
  try {
    const parsedTarget = new URL(targetUrl);
    if (parsedTarget.origin !== parsedEndpoint.origin) {
      return { ok: false, message: "API 请求路径不能跳转到其他源。" };
    }
  } catch {
    return { ok: false, message: "无法构造有效的 API 请求地址。" };
  }

  const authRoute = resolveAuthRoute({
    endpoint: parsedEndpoint.endpoint,
    targetUrl,
  });
  const credentialRoute =
    authRoute === "login" || authRoute === "register" || authRoute === "refresh";
  if (credentialRoute && !profile) {
    return { ok: false, message: "找不到已保存的服务器配置，无法提交登录凭据。" };
  }

  // 已保存档案的风险确认只认档案自身记录：渲染进程不能把未确认的 HTTP 升级为可访问。
  const allowInsecure = profile ? profile.allowInsecure === true : params.allowInsecure === true;
  if (parsedEndpoint.insecure && !allowInsecure) {
    return { ok: false, message: "已阻止向未确认的非本机 HTTP 服务端发送请求。" };
  }

  return {
    ok: true,
    endpoint: parsedEndpoint.endpoint,
    origin: parsedEndpoint.origin,
    targetUrl,
    authRoute,
    credentialRoute,
  };
}

function extractErrorMessage(parsedBody: unknown, fallback: string): string {
  if (parsedBody && typeof parsedBody === "object" && !Array.isArray(parsedBody)) {
    const record = parsedBody as { error?: unknown; message?: unknown };
    if (typeof record.error === "string" && record.error.trim()) {
      return record.error;
    }
    if (typeof record.message === "string" && record.message.trim()) {
      return record.message;
    }
  }
  return fallback;
}

function extractErrorCode(parsedBody: unknown): string | undefined {
  if (!parsedBody || typeof parsedBody !== "object" || Array.isArray(parsedBody)) {
    return undefined;
  }
  const code = (parsedBody as { code?: unknown }).code;
  return typeof code === "string" && code.trim().length > 0 ? code.trim() : undefined;
}

function mapErrorCodeToUnauthorizedReason(code: string | undefined): AuthUnauthorizedReason {
  if (code === "AUTH_REFRESH_EXPIRED" || code === "AUTH_TOKEN_EXPIRED") {
    return "expired";
  }
  if (
    code === "AUTH_SESSION_REVOKED" ||
    code === "AUTH_ACCOUNT_DISABLED" ||
    code === "AUTH_ACCOUNT_PENDING"
  ) {
    return "revoked";
  }
  return "unauthorized";
}

function defaultUnauthorizedMessage(reason: AuthUnauthorizedReason, code?: string): string {
  if (code === "AUTH_ACCOUNT_DISABLED") {
    return "当前账号已被禁用，请联系管理员。";
  }
  if (code === "AUTH_ACCOUNT_PENDING") {
    return "当前账号正在等待管理员审核。";
  }
  if (reason === "expired") {
    return "登录状态已过期，请重新登录。";
  }
  if (reason === "revoked") {
    return "当前设备会话已被注销，请重新登录。";
  }
  return "登录状态已失效，请重新登录。";
}

function isTerminalAccountStateCode(code: string | undefined): code is string {
  return code !== undefined && TERMINAL_ACCOUNT_STATE_CODES.has(code);
}

function isTerminalRefreshErrorCode(code: string | undefined): code is string {
  return code !== undefined && TERMINAL_REFRESH_ERROR_CODES.has(code);
}

function isBusinessAuthErrorCode(code: string | undefined): code is string {
  return code !== undefined && BUSINESS_AUTH_ERROR_CODES.has(code);
}

function shouldAttemptRefresh(errorCode: string | undefined): boolean {
  return errorCode === undefined || ACCESS_TOKEN_ERROR_CODES.has(errorCode);
}

/**
 * 401 是否为终态：显式终态码，或旧版单令牌会话（没有刷新凭据，沿用「401 即登出」的原契约）。
 * 双令牌会话（持有 refreshToken）遇到未知/缺失错误码时视为业务 401，只透出不销毁。
 */
function isTerminalSessionFailure(
  errorCode: string | undefined,
  credentials: StoredAuthCredentials | null,
): boolean {
  if (errorCode !== undefined) {
    return TERMINAL_SESSION_ERROR_CODES.has(errorCode);
  }
  return !credentials?.refreshToken;
}

/** 凭据库里的会话已经换成别的设备会话（退出后换号登录）时，不能拿新会话令牌重放旧请求。 */
function isForeignSession(
  expected: string | null | undefined,
  actual: string | null | undefined,
): boolean {
  if (!expected || !actual) {
    return false;
  }
  return expected !== actual;
}

function shouldProactivelyRefresh(
  accessExpiresAt: string | null | undefined,
  leewayMs: number,
  refreshIfMissing: boolean,
  nowMs: number,
): boolean {
  if (!accessExpiresAt) {
    return refreshIfMissing;
  }
  const expiresMs = Date.parse(accessExpiresAt);
  if (!Number.isFinite(expiresMs)) {
    return refreshIfMissing;
  }
  return expiresMs <= nowMs + leewayMs;
}

function readOptionalString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  return value.trim().length > 0 ? value : undefined;
}

type JsonParseOutcome =
  | { kind: "empty" }
  | { kind: "invalid" }
  | { kind: "json"; value: unknown };

function tryParseJsonText(rawText: string): JsonParseOutcome {
  if (rawText.trim().length === 0) {
    return { kind: "empty" };
  }
  try {
    return { kind: "json", value: JSON.parse(rawText) as unknown };
  } catch {
    return { kind: "invalid" };
  }
}

function unwrapResponseEnvelope<T>(status: number, outcome: JsonParseOutcome): ProxyResponse<T> {
  if (outcome.kind === "empty") {
    return { ok: true, status, data: undefined as T };
  }
  if (outcome.kind === "invalid") {
    return { ok: false, status, message: "服务端返回了无效的 JSON 响应。" };
  }

  const body = outcome.value;
  if (
    body &&
    typeof body === "object" &&
    !Array.isArray(body) &&
    "success" in body &&
    typeof (body as { success?: unknown }).success === "boolean"
  ) {
    const envelope = body as {
      success: boolean;
      data?: unknown;
      error?: unknown;
      message?: unknown;
      code?: unknown;
    };
    if (!envelope.success) {
      const code = extractErrorCode(envelope);
      return {
        ok: false,
        status,
        message: extractErrorMessage(envelope, `请求失败，服务端返回 ${status}。`),
        ...(code ? { code } : {}),
      };
    }
    return {
      ok: true,
      status,
      data: ("data" in envelope ? envelope.data : undefined) as T,
    };
  }

  return { ok: true, status, data: body as T };
}

function formatFetchError(error: unknown): string {
  if (isCertificateError(error)) {
    return "服务端 HTTPS 证书无效或不受信任，请检查证书配置。";
  }
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return "请求超时，请检查网络连接或稍后重试。";
  }
  return "无法连接服务端，请确认网络和服务端地址。";
}

function sanitizeUploadFilename(name: string): string {
  const base = path.basename(name || "upload.bin").replace(/[\r\n"]/g, "");
  return base || "upload.bin";
}

async function resolveUploadBuffer(
  file: ProxyUploadFile,
  isApprovedFilePath?: (filePath: string) => boolean,
): Promise<{ ok: true; data: Uint8Array } | { ok: false; message: string }> {
  if (file.bytes instanceof Uint8Array) {
    if (file.bytes.byteLength > MAX_MULTIPART_FILE_BYTES) {
      return { ok: false, message: "上传文件超过体积限制。" };
    }
    return { ok: true, data: file.bytes };
  }

  if (ArrayBuffer.isView(file.bytes)) {
    const view = file.bytes as ArrayBufferView;
    if (view.byteLength > MAX_MULTIPART_FILE_BYTES) {
      return { ok: false, message: "上传文件超过体积限制。" };
    }
    return { ok: true, data: new Uint8Array(view.buffer, view.byteOffset, view.byteLength) };
  }

  if (typeof file.base64 === "string" && file.base64.length > 0) {
    const buf = Buffer.from(file.base64, "base64");
    if (buf.byteLength > MAX_MULTIPART_FILE_BYTES) {
      return { ok: false, message: "上传文件超过体积限制。" };
    }
    return { ok: true, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
  }

  if (typeof file.filePath === "string" && file.filePath.trim().length > 0) {
    const resolvedPath = path.resolve(file.filePath);
    if (!isApprovedFilePath || !isApprovedFilePath(resolvedPath)) {
      return { ok: false, message: "拒绝读取未通过系统文件选择器授权的本地路径。" };
    }
    try {
      const fileStat = await stat(resolvedPath);
      if (!fileStat.isFile()) {
        return { ok: false, message: "所选路径不是有效文件。" };
      }
      if (fileStat.size > MAX_MULTIPART_FILE_BYTES) {
        return { ok: false, message: "上传文件超过体积限制。" };
      }
      const buf = await readFile(resolvedPath);
      return { ok: true, data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) };
    } catch {
      return { ok: false, message: "无法读取所选本地文件。" };
    }
  }

  return { ok: false, message: "缺少待上传的文件内容。" };
}

function buildSafeMediaResponseHeaders(upstreamHeaders: Headers): Headers {
  const headers = new Headers();
  const hasContentEncoding = upstreamHeaders.has("content-encoding");
  const passthroughKeys = [
    "content-type",
    "cache-control",
    "etag",
    "last-modified",
    "accept-ranges",
    "content-disposition",
  ];
  for (const key of passthroughKeys) {
    const value = upstreamHeaders.get(key);
    if (value) {
      headers.set(key, value);
    }
  }
  if (!hasContentEncoding) {
    const contentLength = upstreamHeaders.get("content-length");
    if (contentLength) {
      headers.set("content-length", contentLength);
    }
  }
  return headers;
}

function extractConditionalMediaHeaders(headersInit?: MediaHeadersInit): Record<string, string> | undefined {
  if (!headersInit) return undefined;
  const source = new Headers(headersInit);
  const extracted: Record<string, string> = {};
  const ifNoneMatch = source.get("if-none-match");
  if (ifNoneMatch) {
    extracted["If-None-Match"] = ifNoneMatch;
  }
  const ifModifiedSince = source.get("if-modified-since");
  if (ifModifiedSince) {
    extracted["If-Modified-Since"] = ifModifiedSince;
  }
  return Object.keys(extracted).length > 0 ? extracted : undefined;
}

export function createApiProxy(deps: ApiProxyDeps): ApiProxy {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const fetchNoStore = (
    input: string,
    init: NonNullable<Parameters<typeof fetchFn>[1]> & { cache?: "no-store" },
  ): Promise<Response> =>
    fetchFn(input, { ...init, cache: "no-store" } as Parameters<typeof fetchFn>[1]);
  const nowFn = deps.now ?? Date.now;
  const deviceName = deps.deviceName ? sanitizeHeaderValue(deps.deviceName) : buildDesktopDeviceName();
  const activeStreams = new Map<string, AbortController>();
  const refreshInFlight = new Map<string, Promise<RefreshAttemptResult>>();

  const isUnexpectedRedirect = (response: Response): boolean =>
    response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);

  const releaseStream = (streamId: string, controller: AbortController): void => {
    if (activeStreams.get(streamId) === controller) {
      activeStreams.delete(streamId);
    }
  };

  const readCredentials = async (profileId: string): Promise<StoredAuthCredentials | null> => {
    if (typeof deps.tokenStore.getCredentials === "function") {
      return deps.tokenStore.getCredentials(profileId);
    }
    const token = await deps.tokenStore.getToken(profileId);
    return token ? { accessToken: token, refreshToken: null } : null;
  };

  const readCredentialStatus = async (profileId: string): Promise<CredentialStatusResult> => {
    if (typeof deps.tokenStore.getCredentialStatus === "function") {
      return deps.tokenStore.getCredentialStatus(profileId);
    }
    const token = await deps.tokenStore.getToken(profileId);
    return token ? { status: "present", hasRefreshToken: false } : { status: "missing" };
  };

  const updateCredentials = async (
    profileId: string,
    expectedAccessToken: string,
    next: Partial<StoredAuthCredentials> & { accessToken: string },
  ): Promise<boolean> => {
    if (typeof deps.tokenStore.updateCredentialsIfCurrent === "function") {
      return deps.tokenStore.updateCredentialsIfCurrent(profileId, expectedAccessToken, next);
    }
    const current = await readCredentials(profileId);
    if (!current || current.accessToken !== expectedAccessToken) {
      return false;
    }
    if (typeof deps.tokenStore.setCredentials === "function") {
      await deps.tokenStore.setCredentials(profileId, {
        ...current,
        ...next,
        refreshToken: next.refreshToken !== undefined ? next.refreshToken : current.refreshToken,
      });
    } else {
      await deps.tokenStore.setToken(profileId, next.accessToken);
    }
    return true;
  };

  const clearCredentials = async (
    profileId: string,
    expectedAccessToken: string,
    expectedRefreshToken?: string | null,
  ): Promise<boolean> => {
    if (typeof deps.tokenStore.clearCredentialsIfCurrent === "function") {
      return deps.tokenStore.clearCredentialsIfCurrent(
        profileId,
        expectedAccessToken,
        expectedRefreshToken,
      );
    }
    return deps.tokenStore.clearTokenIfCurrent(profileId, expectedAccessToken);
  };

  const handleUnauthorized = async (
    profileId: string,
    usedToken: string,
    reason: AuthUnauthorizedReason = "unauthorized",
    message?: string,
    expectedRefreshToken?: string | null,
  ): Promise<boolean> => {
    const cleared =
      expectedRefreshToken !== undefined
        ? await clearCredentials(profileId, usedToken, expectedRefreshToken)
        : await deps.tokenStore.clearTokenIfCurrent(profileId, usedToken);
    deps.onUnauthorized?.({
      profileId,
      cleared,
      reason,
      ...(message ? { message } : {}),
    });
    return cleared;
  };

  const attachClientHeaders = (headers: Headers): void => {
    if (!headers.has("X-Client-Type")) {
      headers.set("X-Client-Type", "desktop");
    }
    if (!headers.has("X-Device-Name")) {
      headers.set("X-Device-Name", deviceName);
    }
  };

  /**
   * 账号禁用（403）/待审（423）是终态：清掉本机凭据并通知渲染进程。
   * 未认证请求（例如登录被拒）只把本地化文案透给渲染进程，不动凭据。
   */
  const rejectTerminalAccountState = async (
    profileId: string,
    usedToken: string | null,
    status: number,
    code: string,
  ): Promise<{ ok: false; status: number; message: string; unauthorized?: true; code: string }> => {
    const message = defaultUnauthorizedMessage("revoked", code);
    if (!usedToken) {
      return { ok: false, status, message, code };
    }
    await handleUnauthorized(profileId, usedToken, "revoked", message);
    return { ok: false, status, message, unauthorized: true, code };
  };

  const executeRefreshCredentials = async (
    profileId: string,
    triggerToken?: string,
  ): Promise<RefreshAttemptResult> => {
    const statusResult = await readCredentialStatus(profileId);
    if (statusResult.status === "unreadable") {
      return {
        status: "transient_error",
        message: "暂时无法读取本机安全凭据存储，请稍后重试。",
        httpStatus: null,
      };
    }

    const creds = await readCredentials(profileId);
    if (!creds) {
      if (triggerToken) {
        return {
          status: "terminal_unauthorized",
          reason: "unauthorized",
          message: "登录状态已失效，请重新登录。",
          cleared: false,
        };
      }
      return { status: "no_refresh_token" };
    }

    if (triggerToken && creds.accessToken !== triggerToken) {
      return {
        status: "refreshed",
        accessToken: creds.accessToken,
        sessionId: creds.sessionId ?? null,
      };
    }

    if (!creds.refreshToken) {
      return { status: "no_refresh_token" };
    }

    let profile: ServerProfile | null = null;
    try {
      profile = (await deps.getProfile?.(profileId)) ?? null;
    } catch {
      return {
        status: "transient_error",
        message: "暂时无法读取本机服务器配置，请稍后重试。",
        httpStatus: null,
      };
    }
    if (!profile) {
      return {
        status: "transient_error",
        message: "找不到已保存的服务器配置，无法刷新登录状态。",
        httpStatus: null,
      };
    }

    const parsedProfile = parseServerEndpoint(profile.endpoint);
    if (!parsedProfile.ok) {
      return {
        status: "transient_error",
        message: parsedProfile.message,
        httpStatus: null,
      };
    }
    if (parsedProfile.insecure && profile.allowInsecure !== true) {
      return {
        status: "transient_error",
        message: "已阻止向未确认的非本机 HTTP 服务端发送刷新请求。",
        httpStatus: null,
      };
    }

    const refreshUrl = `${parsedProfile.endpoint}/api/auth/refresh`;
    const headers = new Headers({
      Accept: "application/json",
      "Content-Type": "application/json",
    });
    attachClientHeaders(headers);

    let response: Response;
    try {
      response = await fetchNoStore(refreshUrl, {
        method: "POST",
        headers,
        body: JSON.stringify({ refreshToken: creds.refreshToken }),
        credentials: "omit",
        redirect: "manual",
        signal: AbortSignal.timeout(REFRESH_REQUEST_TIMEOUT_MS),
      });
    } catch (error) {
      return {
        status: "transient_error",
        message: formatFetchError(error),
        httpStatus: null,
      };
    }

    if (isUnexpectedRedirect(response)) {
      return {
        status: "transient_error",
        message: "服务端返回了意外的重定向，请检查服务器地址配置。",
        httpStatus: response.status || null,
      };
    }

    const rawText = await response.text().catch(() => "");
    const parsedOutcome = tryParseJsonText(rawText);
    const parsedJson = parsedOutcome.kind === "json" ? parsedOutcome.value : null;
    const errorCode = extractErrorCode(parsedJson);

    if (response.status === 401 || response.status === 403 || response.status === 423) {
      if (!isTerminalRefreshErrorCode(errorCode)) {
        // 网关/代理/无结构码/未知码：刷新令牌未必失效，只能按可重试处理并保留凭据。
        return {
          status: "transient_error",
          message: extractErrorMessage(parsedJson, "刷新登录状态失败，请稍后重试。"),
          httpStatus: response.status,
        };
      }
      const reason = mapErrorCodeToUnauthorizedReason(errorCode);
      const fallbackMessage = defaultUnauthorizedMessage(reason, errorCode);
      // 账号禁用/待审一律用本机文案，避免把服务端英文原因直接推给用户。
      const message = isTerminalAccountStateCode(errorCode)
        ? fallbackMessage
        : extractErrorMessage(parsedJson, fallbackMessage);
      const cleared = await handleUnauthorized(
        profileId,
        creds.accessToken,
        reason,
        message,
        creds.refreshToken,
      );
      return {
        status: "terminal_unauthorized",
        reason,
        message,
        cleared,
      };
    }

    if (!response.ok) {
      return {
        status: "transient_error",
        message: extractErrorMessage(parsedJson, `刷新登录状态失败，服务端返回 ${response.status}。`),
        httpStatus: response.status,
      };
    }

    const unwrapped = unwrapResponseEnvelope<Record<string, unknown>>(response.status, parsedOutcome);
    if (!unwrapped.ok) {
      return {
        status: "transient_error",
        message: unwrapped.message,
        httpStatus: response.status,
      };
    }

    const payload =
      unwrapped.data && typeof unwrapped.data === "object" && !Array.isArray(unwrapped.data)
        ? unwrapped.data
        : null;
    const nextAccessToken = readOptionalString(payload?.token);
    if (!nextAccessToken) {
      return {
        status: "transient_error",
        message: "刷新登录响应缺少有效令牌。",
        httpStatus: response.status,
      };
    }

    const nextRefreshToken = readOptionalString(payload?.refreshToken);
    const nextAccessExpiresAt = readOptionalString(payload?.accessExpiresAt);
    const nextRefreshExpiresAt = readOptionalString(payload?.refreshExpiresAt);
    const nextSessionId = readOptionalString(payload?.sessionId);

    // Re-check profile before persisting rotated credentials.
    let currentProfile: ServerProfile | null = null;
    try {
      currentProfile = (await deps.getProfile?.(profileId)) ?? null;
    } catch {
      return {
        status: "transient_error",
        message: "暂时无法读取本机服务器配置，请稍后重试。",
        httpStatus: null,
      };
    }
    const currentEndpoint = currentProfile ? parseServerEndpoint(currentProfile.endpoint) : null;
    if (!currentEndpoint?.ok || currentEndpoint.endpoint !== parsedProfile.endpoint) {
      return {
        status: "transient_error",
        message: "服务器配置已变更，请重新登录。",
        httpStatus: null,
      };
    }

    try {
      const updated = await updateCredentials(profileId, creds.accessToken, {
        accessToken: nextAccessToken,
        // Preserve existing refreshToken when omitted on concurrent grace-window hits.
        ...(nextRefreshToken !== undefined ? { refreshToken: nextRefreshToken } : {}),
        ...(nextAccessExpiresAt !== undefined ? { accessExpiresAt: nextAccessExpiresAt } : {}),
        ...(nextRefreshExpiresAt !== undefined ? { refreshExpiresAt: nextRefreshExpiresAt } : {}),
        ...(nextSessionId !== undefined ? { sessionId: nextSessionId } : {}),
      });
      if (!updated) {
        const latest = await readCredentials(profileId);
        if (latest?.accessToken) {
          return {
            status: "refreshed",
            accessToken: latest.accessToken,
            sessionId: latest.sessionId ?? null,
          };
        }
        return {
          status: "terminal_unauthorized",
          reason: "unauthorized",
          message: "登录状态已失效，请重新登录。",
          cleared: false,
        };
      }
    } catch {
      return {
        status: "transient_error",
        message: "无法更新本机安全凭据存储，请稍后重试。",
        httpStatus: null,
      };
    }

    return {
      status: "refreshed",
      accessToken: nextAccessToken,
      sessionId: nextSessionId ?? creds.sessionId ?? null,
    };
  };

  const refreshCredentials = (
    profileId: string,
    triggerToken?: string,
  ): Promise<RefreshAttemptResult> => {
    const existing = refreshInFlight.get(profileId);
    if (existing) {
      return existing;
    }
    const promise = executeRefreshCredentials(profileId, triggerToken).finally(() => {
      if (refreshInFlight.get(profileId) === promise) {
        refreshInFlight.delete(profileId);
      }
    });
    refreshInFlight.set(profileId, promise);
    return promise;
  };

  async function ensureFreshSession(profileId: string): Promise<EnsureFreshSessionResult> {
    try {
      const id = typeof profileId === "string" ? profileId.trim() : "";
      if (!id) {
        return { status: "skipped" };
      }
      const statusResult = await readCredentialStatus(id);
      if (statusResult.status === "unreadable") {
        return { status: "transient_error", message: "暂时无法读取本机安全凭据存储。" };
      }
      if (statusResult.status !== "present") {
        return { status: "skipped" };
      }
      const creds = await readCredentials(id);
      if (!creds?.refreshToken) {
        return { status: "skipped" };
      }
      if (!shouldProactivelyRefresh(creds.accessExpiresAt, ENSURE_FRESH_LEEWAY_MS, true, nowFn())) {
        return { status: "fresh" };
      }
      const outcome = await refreshCredentials(id);
      if (outcome.status === "refreshed") {
        return { status: "refreshed" };
      }
      if (outcome.status === "terminal_unauthorized") {
        return {
          status: "unauthorized",
          reason: outcome.reason,
          message: outcome.message,
        };
      }
      if (outcome.status === "no_refresh_token") {
        return { status: "skipped" };
      }
      return { status: "transient_error", message: outcome.message };
    } catch {
      return { status: "transient_error" };
    }
  }

  type ResolvedCallAuth =
    | { ok: true; accessToken: string | null; credentials: StoredAuthCredentials | null }
    | { ok: false; status: number | null; message: string; unauthorized?: boolean };

  async function resolveCallAuth(
    profileId: string,
    options: { allowMissing?: boolean; skipProactiveRefresh?: boolean } = {},
  ): Promise<ResolvedCallAuth> {
    const statusResult = await readCredentialStatus(profileId);
    if (statusResult.status === "unreadable") {
      return {
        ok: false,
        status: null,
        message: "暂时无法读取本机安全凭据存储，请稍后重试。",
      };
    }

    const creds = await readCredentials(profileId);
    if (!creds?.accessToken) {
      if (options.allowMissing) {
        return { ok: true, accessToken: null, credentials: null };
      }
      return {
        ok: false,
        status: 401,
        message: "登录状态已失效，请重新登录。",
        unauthorized: true,
      };
    }

    if (
      !options.skipProactiveRefresh &&
      creds.refreshToken &&
      shouldProactivelyRefresh(creds.accessExpiresAt, INLINE_PROACTIVE_REFRESH_LEEWAY_MS, false, nowFn())
    ) {
      const refresh = await refreshCredentials(profileId, creds.accessToken);
      if (refresh.status === "refreshed") {
        const latest = await readCredentials(profileId);
        return {
          ok: true,
          accessToken: refresh.accessToken,
          credentials: latest ?? { ...creds, accessToken: refresh.accessToken },
        };
      }
      if (refresh.status === "terminal_unauthorized") {
        return {
          ok: false,
          status: 401,
          message: refresh.message,
          unauthorized: true,
        };
      }
      // Transient refresh failure falls through and still attempts the call with current accessToken.
    }

    return { ok: true, accessToken: creds.accessToken, credentials: creds };
  }

  async function request<T = unknown>(req: ProxyRequest): Promise<ProxyResponse<T>> {
    const isAuthenticated = Boolean(req.authenticated);
    const target = await validateProxyTarget(
      { ...req, authenticated: isAuthenticated },
      deps.getProfile,
    );
    if (!target.ok) {
      return { ok: false, status: null, message: target.message };
    }

    // 原始信封允许渲染进程读取完整响应体，但凭据路由例外：登录/注册/刷新响应携带明文令牌，
    // 必须继续由主进程剥进 safeStorage，绝不能透传出去（ADR 0053）。
    const wantsRawEnvelope = req.rawEnvelope === true;
    const wantsBinary = req.responseType === "binary";
    if ((wantsRawEnvelope || wantsBinary) && target.credentialRoute) {
      return {
        ok: false,
        status: 400,
        message: "认证凭据路由不支持原始或二进制响应透传。",
      };
    }

    let usedToken: string | null = null;
    let usedCredentials: StoredAuthCredentials | null = null;
    if (isAuthenticated) {
      const auth = await resolveCallAuth(req.profileId, {
        skipProactiveRefresh: target.authRoute === "logout",
      });
      if (!auth.ok) {
        return auth;
      }
      usedToken = auth.accessToken;
      usedCredentials = auth.credentials;
    }

    const method = req.method ?? "GET";
    let bodyPayload = req.body;
    if (
      target.authRoute === "logout" &&
      method.toUpperCase() === "POST" &&
      usedCredentials?.refreshToken
    ) {
      if (bodyPayload === undefined) {
        bodyPayload = { refreshToken: usedCredentials.refreshToken };
      } else if (
        bodyPayload &&
        typeof bodyPayload === "object" &&
        !Array.isArray(bodyPayload) &&
        !Object.prototype.hasOwnProperty.call(bodyPayload, "refreshToken")
      ) {
        bodyPayload = {
          ...(bodyPayload as Record<string, unknown>),
          refreshToken: usedCredentials.refreshToken,
        };
      }
    }

    const timeoutMs = req.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    const serializedBody =
      bodyPayload === undefined
        ? undefined
        : typeof bodyPayload === "string"
          ? bodyPayload
          : JSON.stringify(bodyPayload);

    let response: Response | null = null;
    let parsedOutcome: JsonParseOutcome = { kind: "empty" };
    let lastRawText = "";

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headers = new Headers(req.headers ?? {});
      if (!headers.has("Accept")) {
        headers.set("Accept", wantsBinary ? "*/*" : "application/json");
      }
      if (
        target.authRoute === "login" ||
        target.authRoute === "register" ||
        target.authRoute === "refresh"
      ) {
        attachClientHeaders(headers);
      }
      if (isAuthenticated && usedToken) {
        headers.set("Authorization", `Bearer ${usedToken}`);
      }
      if (serializedBody !== undefined && !headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }

      try {
        response = await fetchNoStore(target.targetUrl, {
          method,
          headers,
          body: serializedBody,
          credentials: "omit",
          redirect: "manual",
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        return { ok: false, status: null, message: formatFetchError(error) };
      }

      if (isUnexpectedRedirect(response)) {
        return {
          ok: false,
          status: response.status || null,
          message: "服务端返回了意外的重定向，请检查服务器地址配置。",
        };
      }

      let rawText: string;
      if (wantsBinary) {
        let bytes: Uint8Array | null;
        try {
          bytes = await readBinaryResponse(response);
        } catch (error) {
          return { ok: false, status: response.status, message: formatFetchError(error) };
        }
        if (!bytes) {
          return { ok: false, status: response.status, message: "服务端响应体超过下载体积限制。" };
        }
        if (response.ok) {
          const contentType = response.headers.get("content-type");
          return {
            ok: true,
            status: response.status,
            data: bytes as T,
            ...(contentType ? { contentType } : {}),
          };
        }
        // 下载错误仍走 JSON 错误识别和 401 刷新流程。
        rawText = new TextDecoder().decode(bytes);
      } else {
        rawText = await response.text().catch(() => "");
      }
      lastRawText = rawText;
      parsedOutcome = tryParseJsonText(rawText);
      const parsedJson = parsedOutcome.kind === "json" ? parsedOutcome.value : null;
      const errorCode = extractErrorCode(parsedJson);

      if (response.status === 401) {
        const message = extractErrorMessage(parsedJson, "登录状态已失效，请重新登录。");
        if (!isAuthenticated) {
          return {
            ok: false,
            status: 401,
            message,
            ...(errorCode ? { code: errorCode } : {}),
          };
        }

        if (isBusinessAuthErrorCode(errorCode)) {
          // 业务校验失败（改密/登录凭据错误）：不刷新、不销毁会话，原样透出。
          return {
            ok: false,
            status: 401,
            message,
            code: errorCode,
          };
        }

        if (target.authRoute === "logout") {
          return {
            ok: false,
            status: 401,
            message,
            ...(errorCode ? { code: errorCode } : {}),
          };
        }

        if (
          attempt === 0 &&
          usedToken &&
          usedCredentials?.refreshToken &&
          shouldAttemptRefresh(errorCode)
        ) {
          const refresh = await refreshCredentials(req.profileId, usedToken);
          if (refresh.status === "refreshed") {
            if (isForeignSession(usedCredentials.sessionId, refresh.sessionId)) {
              // 凭据已换成另一个设备会话（退出后换号登录）：不重放，也不销毁新会话。
              return {
                ok: false,
                status: 401,
                message,
                ...(errorCode ? { code: errorCode } : {}),
              };
            }
            usedToken = refresh.accessToken;
            continue;
          }
          if (refresh.status === "transient_error") {
            return {
              ok: false,
              status: refresh.httpStatus,
              message: refresh.message,
            };
          }
          if (refresh.status === "terminal_unauthorized") {
            return {
              ok: false,
              status: 401,
              message: refresh.message,
              unauthorized: true,
              ...(errorCode ? { code: errorCode } : {}),
            };
          }
          // no_refresh_token falls through to legacy handling.
        }

        if (parsedOutcome.kind !== "json") {
          return {
            ok: false,
            status: 502,
            message: "服务端返回了非预期的未授权响应，已保留本地登录状态，请检查网络或代理设置。",
          };
        }

        if (usedToken && !isTerminalSessionFailure(errorCode, usedCredentials)) {
          // 业务 401（未知或缺失错误码的双令牌会话）：透出错误但不销毁本机凭据。
          return {
            ok: false,
            status: 401,
            message,
            ...(errorCode ? { code: errorCode } : {}),
          };
        }
        if (usedToken) {
          const reason = mapErrorCodeToUnauthorizedReason(errorCode);
          await handleUnauthorized(req.profileId, usedToken, reason, message);
        }
        return {
          ok: false,
          status: 401,
          message,
          unauthorized: true,
          ...(errorCode ? { code: errorCode } : {}),
        };
      }

      break;
    }

    if (!response) {
      return { ok: false, status: null, message: "请求未能完成，请重试。" };
    }

    const parsedJson = parsedOutcome.kind === "json" ? parsedOutcome.value : null;
    const errorCode = extractErrorCode(parsedJson);
    const responseContentType = response.headers.get("content-type") ?? undefined;

    if (!response.ok) {
      if (
        (response.status === 403 || response.status === 423) &&
        isTerminalAccountStateCode(errorCode)
      ) {
        return rejectTerminalAccountState(req.profileId, usedToken, response.status, errorCode);
      }
      const message = extractErrorMessage(
        parsedJson,
        `请求失败，服务端返回 ${response.status}。`,
      );
      return {
        ok: false,
        status: response.status,
        message,
        ...(errorCode ? { code: errorCode } : {}),
        ...(wantsRawEnvelope || wantsBinary
          ? {
              rawBody:
                parsedOutcome.kind === "json" ? parsedOutcome.value : lastRawText || undefined,
              ...(responseContentType ? { contentType: responseContentType } : {}),
            }
          : {}),
      };
    }

    if (wantsRawEnvelope) {
      const rawData =
        parsedOutcome.kind === "json"
          ? parsedOutcome.value
          : parsedOutcome.kind === "empty"
            ? undefined
            : lastRawText;
      return {
        ok: true,
        status: response.status,
        data: rawData as T,
        ...(responseContentType ? { contentType: responseContentType } : {}),
      };
    }

    const unwrapped = unwrapResponseEnvelope<T>(response.status, parsedOutcome);
    if (!unwrapped.ok) {
      return unwrapped;
    }
    if (!target.credentialRoute) {
      return unwrapped;
    }

    // 写入前再核对一次：请求在途期间档案可能被删除，或 endpoint 被改写（id 沿用旧档案）。
    let currentProfile: ServerProfile | null = null;
    try {
      currentProfile = req.profileId ? (await deps.getProfile?.(req.profileId)) ?? null : null;
    } catch {
      return { ok: false, status: null, message: "暂时无法读取本机服务器配置，请稍后重试。" };
    }
    const currentEndpoint = currentProfile ? parseServerEndpoint(currentProfile.endpoint) : null;
    if (!currentEndpoint?.ok || currentEndpoint.endpoint !== target.endpoint) {
      return { ok: false, status: null, message: "服务器配置已变更，请重新登录。" };
    }

    let captured: CapturedAuthCredential;
    try {
      captured = await captureAuthCredential({
        profileId: req.profileId,
        data: unwrapped.data,
        tokenStore: deps.tokenStore,
      });
    } catch (error) {
      if (error instanceof TokenEncryptionUnavailableError) {
        return {
          ok: false,
          status: null,
          message:
            "当前系统的安全凭据存储不可用，无法保存登录状态。请检查系统钥匙串或凭据管理器后重试。",
        };
      }
      return { ok: false, status: null, message: "无法在本机保存登录凭据，请检查磁盘后重试。" };
    }
    if (captured.signedIn) {
      deps.onCredentialStored?.({ profileId: req.profileId });
    }
    return { ok: true, status: unwrapped.status, data: captured.data as T };
  }

  async function uploadMultipart<T = unknown>(req: ProxyUploadRequest): Promise<ProxyResponse<T>> {
    const isAuthenticated = req.authenticated !== false;
    const target = await validateProxyTarget(
      { ...req, authenticated: isAuthenticated },
      deps.getProfile,
    );
    if (!target.ok) {
      return { ok: false, status: null, message: target.message };
    }

    // 原始信封允许渲染进程读取完整响应体，但凭据路由例外：登录/注册/刷新响应携带明文令牌，
    // 必须继续由主进程剥进 safeStorage，绝不能透传出去（ADR 0053）。
    const wantsRawEnvelope = req.rawEnvelope === true;
    if (wantsRawEnvelope && target.credentialRoute) {
      return {
        ok: false,
        status: 400,
        message: "认证凭据路由不支持原始响应透传。",
      };
    }

    let usedToken: string | null = null;
    let usedCredentials: StoredAuthCredentials | null = null;
    if (isAuthenticated) {
      const auth = await resolveCallAuth(req.profileId);
      if (!auth.ok) {
        return auth;
      }
      usedToken = auth.accessToken;
      usedCredentials = auth.credentials;
    }

    // 归一化上传目标：多文件（知识库批量上传）与单文件（聊天附件）共用同一条通道。
    const uploadDescriptors: Array<{ fieldName: string; file: ProxyUploadFile }> = [];
    if (Array.isArray(req.files) && req.files.length > 0) {
      for (const item of req.files) {
        uploadDescriptors.push({ fieldName: item.fieldName || req.fieldName || "file", file: item });
      }
    } else if (req.file) {
      uploadDescriptors.push({
        fieldName: req.file.fieldName || req.fieldName || "file",
        file: req.file,
      });
    }
    if (uploadDescriptors.length === 0) {
      return { ok: false, status: null, message: "缺少待上传的文件内容。" };
    }

    const resolvedFiles: Array<{
      fieldName: string;
      bytes: Uint8Array;
      mimeType: string;
      fileName: string;
    }> = [];
    let totalBytes = 0;
    for (const entry of uploadDescriptors) {
      const resolved = await resolveUploadBuffer(entry.file, deps.isApprovedFilePath);
      if (!resolved.ok) {
        return { ok: false, status: null, message: resolved.message };
      }
      totalBytes += resolved.data.byteLength;
      if (totalBytes > MAX_MULTIPART_FILE_BYTES) {
        return { ok: false, status: null, message: "上传文件超过体积限制。" };
      }
      resolvedFiles.push({
        fieldName: entry.fieldName,
        bytes: resolved.data,
        mimeType: entry.file.mimeType || "application/octet-stream",
        fileName: sanitizeUploadFilename(entry.file.name),
      });
    }

    const buildFormData = (): FormData => {
      const formData = new FormData();
      for (const item of resolvedFiles) {
        const byteCopy = new Uint8Array(item.bytes.byteLength);
        byteCopy.set(item.bytes);
        formData.append(
          item.fieldName,
          new Blob([byteCopy], { type: item.mimeType }),
          item.fileName,
        );
      }

      if (req.fields) {
        for (const [key, value] of Object.entries(req.fields)) {
          if (value !== undefined && value !== null) {
            formData.append(key, String(value));
          }
        }
      }
      if (Array.isArray(req.fieldEntries)) {
        for (const pair of req.fieldEntries) {
          if (!Array.isArray(pair) || pair.length !== 2) continue;
          formData.append(String(pair[0]), String(pair[1]));
        }
      }
      return formData;
    };

    let response: Response | null = null;
    let parsedOutcome: JsonParseOutcome = { kind: "empty" };
    let lastRawText = "";

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const headers = new Headers({ Accept: "application/json" });
      if (isAuthenticated && usedToken) {
        headers.set("Authorization", `Bearer ${usedToken}`);
      }

      try {
        response = await fetchNoStore(target.targetUrl, {
          method: "POST",
          headers,
          body: buildFormData(),
          credentials: "omit",
          redirect: "manual",
          signal:
            typeof req.timeoutMs === "number" && req.timeoutMs > 0
              ? AbortSignal.timeout(req.timeoutMs)
              : undefined,
        });
      } catch (error) {
        return { ok: false, status: null, message: formatFetchError(error) };
      }

      if (isUnexpectedRedirect(response)) {
        return {
          ok: false,
          status: response.status || null,
          message: "服务端返回了意外的重定向，上传已中止。",
        };
      }

      const rawText = await response.text().catch(() => "");
      lastRawText = rawText;
      parsedOutcome = tryParseJsonText(rawText);
      const parsedJson = parsedOutcome.kind === "json" ? parsedOutcome.value : null;
      const errorCode = extractErrorCode(parsedJson);

      if (response.status === 401) {
        const message = extractErrorMessage(parsedJson, "登录状态已失效，请重新登录。");
        if (!isAuthenticated) {
          return {
            ok: false,
            status: 401,
            message,
            ...(errorCode ? { code: errorCode } : {}),
          };
        }

        if (isBusinessAuthErrorCode(errorCode)) {
          // 业务校验失败（改密/登录凭据错误）：不刷新、不销毁会话，原样透出。
          return {
            ok: false,
            status: 401,
            message,
            code: errorCode,
          };
        }

        if (
          attempt === 0 &&
          usedToken &&
          usedCredentials?.refreshToken &&
          shouldAttemptRefresh(errorCode)
        ) {
          const refresh = await refreshCredentials(req.profileId, usedToken);
          if (refresh.status === "refreshed") {
            if (isForeignSession(usedCredentials.sessionId, refresh.sessionId)) {
              // 凭据已换成另一个设备会话（退出后换号登录）：不重放，也不销毁新会话。
              return {
                ok: false,
                status: 401,
                message,
                ...(errorCode ? { code: errorCode } : {}),
              };
            }
            usedToken = refresh.accessToken;
            continue;
          }
          if (refresh.status === "transient_error") {
            return {
              ok: false,
              status: refresh.httpStatus,
              message: refresh.message,
            };
          }
          if (refresh.status === "terminal_unauthorized") {
            return {
              ok: false,
              status: 401,
              message: refresh.message,
              unauthorized: true,
              ...(errorCode ? { code: errorCode } : {}),
            };
          }
        }

        if (parsedOutcome.kind !== "json") {
          return {
            ok: false,
            status: 502,
            message: "服务端返回了非预期的未授权响应，已保留本地登录状态，请检查网络或代理设置。",
          };
        }

        if (usedToken && !isTerminalSessionFailure(errorCode, usedCredentials)) {
          // 业务 401（未知或缺失错误码的双令牌会话）：透出错误但不销毁本机凭据。
          return {
            ok: false,
            status: 401,
            message,
            ...(errorCode ? { code: errorCode } : {}),
          };
        }
        if (usedToken) {
          const reason = mapErrorCodeToUnauthorizedReason(errorCode);
          await handleUnauthorized(req.profileId, usedToken, reason, message);
        }
        return {
          ok: false,
          status: 401,
          message,
          unauthorized: true,
          ...(errorCode ? { code: errorCode } : {}),
        };
      }

      break;
    }

    if (!response) {
      return { ok: false, status: null, message: "上传未能完成，请重试。" };
    }

    const parsedJson = parsedOutcome.kind === "json" ? parsedOutcome.value : null;
    const errorCode = extractErrorCode(parsedJson);
    const responseContentType = response.headers.get("content-type") ?? undefined;

    if (!response.ok) {
      if (
        (response.status === 403 || response.status === 423) &&
        isTerminalAccountStateCode(errorCode)
      ) {
        return rejectTerminalAccountState(req.profileId, usedToken, response.status, errorCode);
      }
      const message = extractErrorMessage(
        parsedJson,
        `上传失败，服务端返回 ${response.status}。`,
      );
      return {
        ok: false,
        status: response.status,
        message,
        ...(errorCode ? { code: errorCode } : {}),
        ...(wantsRawEnvelope
          ? {
              rawBody:
                parsedOutcome.kind === "json" ? parsedOutcome.value : lastRawText || undefined,
              ...(responseContentType ? { contentType: responseContentType } : {}),
            }
          : {}),
      };
    }

    if (wantsRawEnvelope) {
      const rawData =
        parsedOutcome.kind === "json"
          ? parsedOutcome.value
          : parsedOutcome.kind === "empty"
            ? undefined
            : lastRawText;
      return {
        ok: true,
        status: response.status,
        data: rawData as T,
        ...(responseContentType ? { contentType: responseContentType } : {}),
      };
    }

    return unwrapResponseEnvelope<T>(response.status, parsedOutcome);
  }

  async function pumpStream(
    streamId: string,
    response: Response,
    controller: AbortController,
  ): Promise<void> {
    const reader = response.body?.getReader?.();
    if (!reader) {
      activeStreams.delete(streamId);
      deps.onStreamEvent?.({
        streamId,
        type: "error",
        status: response.status,
        message: "当前响应不支持流式读取。",
      });
      return;
    }

    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (controller.signal.aborted) {
          break;
        }
        if (value) {
          buffer += decoder.decode(value, { stream: true });
          const batch = splitSseLines(buffer);
          buffer = batch.remaining;
          for (const line of batch.lines) {
            deps.onStreamEvent?.({ streamId, type: "line", line });
          }
        }
        if (done) {
          buffer += decoder.decode();
          const finalBatch = splitSseLines(buffer, true);
          for (const line of finalBatch.lines) {
            deps.onStreamEvent?.({ streamId, type: "line", line });
          }
          break;
        }
      }
      deps.onStreamEvent?.({ streamId, type: "end" });
    } catch {
      if (controller.signal.aborted) {
        deps.onStreamEvent?.({ streamId, type: "end" });
      } else {
        deps.onStreamEvent?.({
          streamId,
          type: "error",
          status: null,
          message: "流式连接已中断，请重试。",
        });
      }
    } finally {
      try {
        reader.releaseLock();
      } catch {
        // Ignore already-released reader
      }
      if (activeStreams.get(streamId) === controller) {
        activeStreams.delete(streamId);
      }
    }
  }

  async function streamStart(
    req: ProxyStreamStartRequest,
  ): Promise<
    | { ok: true }
    | { ok: false; status: number | null; message: string; unauthorized?: boolean; code?: string }
  > {
    const target = await validateProxyTarget({ ...req, authenticated: true }, deps.getProfile);
    if (!target.ok) {
      return { ok: false, status: null, message: target.message };
    }

    const auth = await resolveCallAuth(req.profileId);
    if (!auth.ok) {
      return auth;
    }
    let usedToken = auth.accessToken!;
    const usedCredentials = auth.credentials;

    const existing = activeStreams.get(req.streamId);
    if (existing) {
      activeStreams.delete(req.streamId);
      existing.abort();
    }

    const controller = new AbortController();
    activeStreams.set(req.streamId, controller);

    const serializedBody = JSON.stringify(req.body ?? {});
    let response: Response | null = null;

    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        response = await fetchNoStore(target.targetUrl, {
          method: "POST",
          headers: {
            Accept: "text/event-stream",
            Authorization: `Bearer ${usedToken}`,
            "Content-Type": "application/json",
          },
          body: serializedBody,
          credentials: "omit",
          redirect: "manual",
          signal: controller.signal,
        });
      } catch (error) {
        releaseStream(req.streamId, controller);
        if (controller.signal.aborted) {
          return { ok: false, status: null, message: "请求已取消。" };
        }
        return { ok: false, status: null, message: formatFetchError(error) };
      }

      if (response.status === 401) {
        const rawText = await response.text().catch(() => "");
        const parsed = tryParseJsonText(rawText);
        const parsedJson = parsed.kind === "json" ? parsed.value : null;
        const errorCode = extractErrorCode(parsedJson);
        const message = extractErrorMessage(parsedJson, "登录状态已失效，请重新登录。");

        if (isBusinessAuthErrorCode(errorCode)) {
          // 业务校验失败（改密/登录凭据错误）：不刷新、不销毁会话，原样透出。
          releaseStream(req.streamId, controller);
          return { ok: false, status: 401, message, code: errorCode };
        }

        if (attempt === 0 && usedCredentials?.refreshToken && shouldAttemptRefresh(errorCode)) {
          const refresh = await refreshCredentials(req.profileId, usedToken);
          if (controller.signal.aborted) {
            releaseStream(req.streamId, controller);
            return { ok: false, status: null, message: "请求已取消。" };
          }
          if (refresh.status === "refreshed") {
            if (isForeignSession(usedCredentials?.sessionId, refresh.sessionId)) {
              releaseStream(req.streamId, controller);
              // 凭据已换成另一个设备会话（退出后换号登录）：不重放，也不销毁新会话。
              return {
                ok: false,
                status: 401,
                message,
                ...(errorCode ? { code: errorCode } : {}),
              };
            }
            usedToken = refresh.accessToken;
            continue;
          }
          releaseStream(req.streamId, controller);
          if (refresh.status === "transient_error") {
            return {
              ok: false,
              status: refresh.httpStatus,
              message: refresh.message,
            };
          }
          if (refresh.status === "terminal_unauthorized") {
            return {
              ok: false,
              status: 401,
              message: refresh.message,
              unauthorized: true,
              ...(errorCode ? { code: errorCode } : {}),
            };
          }
        }

        releaseStream(req.streamId, controller);
        if (parsed.kind !== "json") {
          return {
            ok: false,
            status: 502,
            message: "服务端返回了非预期的未授权响应，已保留本地登录状态，请检查网络或代理设置。",
          };
        }

        if (!isTerminalSessionFailure(errorCode, usedCredentials)) {
          // 业务 401（未知或缺失错误码的双令牌会话）：透出错误但不销毁本机凭据。
          return {
            ok: false,
            status: 401,
            message,
            ...(errorCode ? { code: errorCode } : {}),
          };
        }
        const reason = mapErrorCodeToUnauthorizedReason(errorCode);
        await handleUnauthorized(req.profileId, usedToken, reason, message);
        return {
          ok: false,
          status: 401,
          message,
          unauthorized: true,
          ...(errorCode ? { code: errorCode } : {}),
        };
      }

      break;
    }

    if (!response) {
      releaseStream(req.streamId, controller);
      return { ok: false, status: null, message: "流式请求未能完成，请重试。" };
    }

    if (isUnexpectedRedirect(response)) {
      releaseStream(req.streamId, controller);
      return {
        ok: false,
        status: response.status || null,
        message: "服务端返回了意外的重定向，请检查服务器地址配置。",
      };
    }

    if (!response.ok) {
      releaseStream(req.streamId, controller);
      const rawText = await response.text().catch(() => "");
      const parsed = tryParseJsonText(rawText);
      const parsedJson = parsed.kind === "json" ? parsed.value : null;
      const errorCode = extractErrorCode(parsedJson);
      if (
        (response.status === 403 || response.status === 423) &&
        isTerminalAccountStateCode(errorCode)
      ) {
        return rejectTerminalAccountState(req.profileId, usedToken, response.status, errorCode);
      }
      const message = extractErrorMessage(
        parsedJson,
        `发送失败，服务端返回 ${response.status}。`,
      );
      return {
        ok: false,
        status: response.status,
        message,
        ...(errorCode ? { code: errorCode } : {}),
      };
    }

    if (!response.body || typeof response.body.getReader !== "function") {
      releaseStream(req.streamId, controller);
      return {
        ok: false,
        status: response.status,
        message: "当前响应不包含可读的流式正文。",
      };
    }

    void pumpStream(req.streamId, response, controller);
    return { ok: true };
  }

  function streamAbort(streamId: string): void {
    const controller = activeStreams.get(streamId);
    if (!controller) return;
    activeStreams.delete(streamId);
    controller.abort();
  }

  function abortAllStreams(): void {
    const controllers = [...activeStreams.values()];
    activeStreams.clear();
    for (const controller of controllers) {
      controller.abort();
    }
  }

  async function fetchMedia(params: {
    profileId: string;
    endpoint?: string;
    rawUrl: string;
    method?: string;
    headers?: MediaHeadersInit;
    signal?: AbortSignal;
  }): Promise<MediaFetchResult> {
    const rawUrl = typeof params.rawUrl === "string" ? params.rawUrl.trim() : "";
    if (!rawUrl || rawUrl.startsWith("//") || /[\x00-\x1f\x7f\\]/.test(rawUrl)) {
      return { ok: false, status: 400, message: "无效的媒体资源地址。" };
    }

    const conditionalHeaders = extractConditionalMediaHeaders(params.headers);

    let profile: ServerProfile | null = null;
    if (params.profileId && deps.getProfile) {
      try {
        profile = await deps.getProfile(params.profileId);
      } catch {
        return { ok: false, status: 503, message: "暂时无法读取本机服务器配置，请稍后重试。" };
      }
    }
    const parsedProfileEndpoint = profile ? parseServerEndpoint(profile.endpoint) : null;
    const profileEndpoint = parsedProfileEndpoint?.ok ? parsedProfileEndpoint.endpoint : null;
    // 凭据只跟随「已保存档案」的同源判定；渲染进程传入的 endpoint 不能成为鉴权依据。
    const profileOrigin = parsedProfileEndpoint?.ok ? parsedProfileEndpoint.origin : null;
    const fallbackEndpoint =
      !params.profileId && params.endpoint ? parseServerEndpoint(params.endpoint) : null;
    const relativeBase =
      profileEndpoint ?? (fallbackEndpoint?.ok ? fallbackEndpoint.endpoint : null);
    const allowProfileInsecure = profile?.allowInsecure === true;

    let resolvedTarget: string;
    if (/^https?:\/\//i.test(rawUrl)) {
      resolvedTarget = rawUrl;
    } else if (/^[a-z][a-z0-9+.-]*:/i.test(rawUrl)) {
      return { ok: false, status: 400, message: "不支持的媒体资源协议。" };
    } else {
      if (!relativeBase) {
        return { ok: false, status: 404, message: "找不到对应的服务器配置，无法解析相对地址。" };
      }
      resolvedTarget = rawUrl.startsWith("/")
        ? `${relativeBase}${rawUrl}`
        : `${relativeBase}/${rawUrl}`;
    }

    let currentUrl: URL;
    try {
      currentUrl = new URL(resolvedTarget);
    } catch {
      return { ok: false, status: 400, message: "媒体资源地址格式无效。" };
    }

    for (let redirectCount = 0; redirectCount <= MAX_MEDIA_REDIRECTS; redirectCount += 1) {
      if (
        (currentUrl.protocol !== "http:" && currentUrl.protocol !== "https:") ||
        currentUrl.username ||
        currentUrl.password
      ) {
        return { ok: false, status: 400, message: "媒体资源协议或认证信息不被允许。" };
      }

      const isSameOrigin = Boolean(profileOrigin && currentUrl.origin === profileOrigin);
      if (currentUrl.protocol === "http:" && !isLoopbackHost(currentUrl.hostname)) {
        if (!isSameOrigin || !allowProfileInsecure) {
          return { ok: false, status: 403, message: "已阻止加载未加密的非本机 HTTP 媒体资源。" };
        }
      }

      let usedToken: string | null = null;
      let usedCredentials: StoredAuthCredentials | null = null;
      if (isSameOrigin && params.profileId) {
        const auth = await resolveCallAuth(params.profileId, { allowMissing: true });
        if (!auth.ok) {
          return {
            ok: false,
            status: auth.status ?? 503,
            message: auth.message,
            ...(auth.unauthorized ? { unauthorized: true } : {}),
          };
        }
        usedToken = auth.accessToken;
        usedCredentials = auth.credentials;
      }

      let upstream: Response | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const headers = new Headers();
        if (redirectCount === 0 && conditionalHeaders) {
          for (const [key, value] of Object.entries(conditionalHeaders)) {
            headers.set(key, value);
          }
        }
        if (isSameOrigin && usedToken) {
          headers.set("Authorization", `Bearer ${usedToken}`);
        }

        try {
          upstream = await fetchNoStore(currentUrl.toString(), {
            method: params.method === "HEAD" ? "HEAD" : "GET",
            headers,
            credentials: "omit",
            redirect: "manual",
            signal: params.signal,
          });
        } catch (error) {
          return { ok: false, status: 502, message: formatFetchError(error) };
        }

        if (upstream.status === 401 && isSameOrigin && usedToken && params.profileId) {
          if (attempt === 0 && usedCredentials?.refreshToken) {
            const refresh = await refreshCredentials(params.profileId, usedToken);
            if (refresh.status === "refreshed") {
              if (isForeignSession(usedCredentials.sessionId, refresh.sessionId)) {
                return { ok: false, status: 401, message: "媒体资源未授权，无法加载。" };
              }
              usedToken = refresh.accessToken;
              continue;
            }
            if (refresh.status === "transient_error") {
              return {
                ok: false,
                status: refresh.httpStatus ?? 502,
                message: refresh.message,
              };
            }
            if (refresh.status === "terminal_unauthorized") {
              return {
                ok: false,
                status: 401,
                message: refresh.message,
                unauthorized: true,
              };
            }
          }
          // Never wipe the whole workspace session from a lone media subresource 401.
          return {
            ok: false,
            status: 401,
            message: "媒体资源未授权，无法加载。",
          };
        }

        break;
      }

      if (!upstream) {
        return { ok: false, status: 502, message: "媒体资源请求未能完成。" };
      }

      const isRedirectStatus =
        upstream.status === 301 ||
        upstream.status === 302 ||
        upstream.status === 303 ||
        upstream.status === 307 ||
        upstream.status === 308;

      if (isRedirectStatus) {
        const location = upstream.headers.get("location");
        if (!location) {
          return { ok: false, status: 502, message: "重定向响应缺少目标地址。" };
        }
        try {
          currentUrl = new URL(location, currentUrl);
        } catch {
          return { ok: false, status: 502, message: "重定向目标地址无效。" };
        }
        continue;
      }

      return {
        ok: true,
        response: upstream,
        finalUrl: currentUrl.toString(),
      };
    }

    return { ok: false, status: 508, message: "媒体资源重定向次数过多。" };
  }

  async function handleMediaProtocol(request: {
    url: string;
    method?: string;
    headers?: MediaHeadersInit;
    signal?: AbortSignal;
  }): Promise<Response> {
    let parsedReq: URL;
    try {
      parsedReq = new URL(request.url);
    } catch {
      return new Response("Invalid aichat-media URL", { status: 400 });
    }

    if (parsedReq.protocol !== "aichat-media:") {
      return new Response("Unsupported protocol", { status: 400 });
    }

    const rawUrl = parsedReq.searchParams.get("url")?.trim() ?? "";
    if (!rawUrl) {
      return new Response("Missing url parameter", { status: 400 });
    }
    if (parsedReq.hostname === "search-image") {
      return fetchSearchImage(rawUrl, request.method, request.signal);
    }

    const result = await fetchMedia({
      profileId: parsedReq.searchParams.get("profileId")?.trim() ?? "",
      rawUrl,
      method: request.method,
      headers: extractConditionalMediaHeaders(request.headers),
      signal: request.signal,
    });

    if (!result.ok) {
      return new Response(result.message, { status: result.status });
    }

    const upstream = result.response;
    const isNullBodyStatus =
      upstream.status === 204 || upstream.status === 205 || upstream.status === 304;
    if (isNullBodyStatus && upstream.body) {
      await upstream.body.cancel().catch(() => {});
    }
    return new Response(isNullBodyStatus ? null : upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: buildSafeMediaResponseHeaders(upstream.headers),
    });
  }

  return {
    request,
    uploadMultipart,
    streamStart,
    streamAbort,
    abortAllStreams,
    ensureFreshSession,
    fetchMedia,
    handleMediaProtocol,
    activeStreamCount: () => activeStreams.size,
  };
}
