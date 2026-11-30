import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { splitSseLines } from "@aichat/shared/sse-reader";
import type {
  ProxyRequest,
  ProxyResponse,
  ProxyStreamEvent,
  ProxyStreamStartRequest,
  ProxyUploadRequest,
} from "../shared/ipc-contract";
import type { ServerProfile } from "../shared/types";
import {
  captureAuthCredential,
  isAuthCredentialRequest,
  type CapturedAuthCredential,
} from "./auth-credential";
import { isCertificateError, isLoopbackHost, parseServerEndpoint } from "./connection";
import { TokenEncryptionUnavailableError, type TokenStore } from "./token-store";

const DEFAULT_REQUEST_TIMEOUT_MS = 30000;
const MAX_MEDIA_REDIRECTS = 5;
const MAX_MULTIPART_FILE_BYTES = 100 * 1024 * 1024;

export interface ApiProxyDeps {
  fetch?: typeof globalThis.fetch;
  tokenStore: Pick<TokenStore, "getToken" | "clearTokenIfCurrent" | "setToken">;
  getProfile?: (profileId: string) => Promise<ServerProfile | null> | ServerProfile | null;
  onUnauthorized?: (event: { profileId: string; cleared: boolean }) => void;
  onCredentialStored?: (event: { profileId: string }) => void;
  onStreamEvent?: (event: ProxyStreamEvent) => void;
  isApprovedFilePath?: (filePath: string) => boolean;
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

export interface ApiProxy {
  request<T = unknown>(req: ProxyRequest): Promise<ProxyResponse<T>>;
  uploadMultipart<T = unknown>(req: ProxyUploadRequest): Promise<ProxyResponse<T>>;
  streamStart(
    req: ProxyStreamStartRequest,
  ): Promise<{ ok: true } | { ok: false; status: number | null; message: string; unauthorized?: boolean }>;
  streamAbort(streamId: string): void;
  abortAllStreams(): void;
  fetchMedia(params: {
    profileId: string;
    endpoint?: string;
    rawUrl: string;
    method?: string;
    signal?: AbortSignal;
  }): Promise<MediaFetchResult>;
  handleMediaProtocol(request: { url: string; method?: string; signal?: AbortSignal }): Promise<Response>;
  activeStreamCount(): number;
}

type ValidatedTarget =
  | {
      ok: true;
      endpoint: string;
      origin: string;
      targetUrl: string;
      /** 登录/注册路由必须绑定已保存档案；凭据只允许写入该档案。 */
      credentialRoute: boolean;
    }
  | {
      ok: false;
      message: string;
    };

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

  const profile = params.profileId ? await getProfile?.(params.profileId) : null;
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

  const credentialRoute = isAuthCredentialRequest({
    endpoint: parsedEndpoint.endpoint,
    targetUrl,
  });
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
    const envelope = body as { success: boolean; data?: unknown; error?: unknown; message?: unknown };
    if (!envelope.success) {
      return {
        ok: false,
        status,
        message: extractErrorMessage(envelope, `请求失败，服务端返回 ${status}。`),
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
  file: ProxyUploadRequest["file"],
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

export function createApiProxy(deps: ApiProxyDeps): ApiProxy {
  const fetchFn = deps.fetch ?? globalThis.fetch;
  const activeStreams = new Map<string, AbortController>();

  const isUnexpectedRedirect = (response: Response): boolean =>
    response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400);

  const releaseStream = (streamId: string, controller: AbortController): void => {
    if (activeStreams.get(streamId) === controller) {
      activeStreams.delete(streamId);
    }
  };

  const handleUnauthorized = async (profileId: string, usedToken: string): Promise<boolean> => {
    const cleared = await deps.tokenStore.clearTokenIfCurrent(profileId, usedToken);
    deps.onUnauthorized?.({ profileId, cleared });
    return cleared;
  };

  async function request<T = unknown>(req: ProxyRequest): Promise<ProxyResponse<T>> {
    const isAuthenticated = Boolean(req.authenticated);
    const target = await validateProxyTarget(
      { ...req, authenticated: isAuthenticated },
      deps.getProfile,
    );
    if (!target.ok) {
      return { ok: false, status: null, message: target.message };
    }

    const headers = new Headers(req.headers ?? {});
    if (!headers.has("Accept")) {
      headers.set("Accept", "application/json");
    }

    let usedToken: string | null = null;
    if (isAuthenticated) {
      usedToken = await deps.tokenStore.getToken(req.profileId);
      if (!usedToken) {
        return {
          ok: false,
          status: 401,
          message: "登录状态已失效，请重新登录。",
          unauthorized: true,
        };
      }
      headers.set("Authorization", `Bearer ${usedToken}`);
    }

    let body: string | undefined;
    if (req.body !== undefined) {
      if (!headers.has("Content-Type")) {
        headers.set("Content-Type", "application/json");
      }
      body = typeof req.body === "string" ? req.body : JSON.stringify(req.body);
    }

    const timeoutMs = req.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    let response: Response;
    try {
      response = await fetchFn(target.targetUrl, {
        method: req.method ?? "GET",
        headers,
        body,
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

    const rawText = await response.text().catch(() => "");
    const parsedOutcome = tryParseJsonText(rawText);

    if (response.status === 401) {
      if (isAuthenticated && usedToken) {
        await handleUnauthorized(req.profileId, usedToken);
      }
      const message = extractErrorMessage(
        parsedOutcome.kind === "json" ? parsedOutcome.value : null,
        "登录状态已失效，请重新登录。",
      );
      return {
        ok: false,
        status: 401,
        message,
        ...(isAuthenticated ? { unauthorized: true } : {}),
      };
    }

    if (!response.ok) {
      const message = extractErrorMessage(
        parsedOutcome.kind === "json" ? parsedOutcome.value : null,
        `请求失败，服务端返回 ${response.status}。`,
      );
      return { ok: false, status: response.status, message };
    }

    const unwrapped = unwrapResponseEnvelope<T>(response.status, parsedOutcome);
    if (!unwrapped.ok) {
      return unwrapped;
    }
    if (!target.credentialRoute) {
      return unwrapped;
    }

    // 写入前再核对一次：请求在途期间档案可能被删除，或 endpoint 被改写（id 沿用旧档案）。
    const currentProfile = req.profileId ? await deps.getProfile?.(req.profileId) : null;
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

    let usedToken: string | null = null;
    const headers = new Headers({ Accept: "application/json" });
    if (isAuthenticated) {
      usedToken = await deps.tokenStore.getToken(req.profileId);
      if (!usedToken) {
        return {
          ok: false,
          status: 401,
          message: "登录状态已失效，请重新登录。",
          unauthorized: true,
        };
      }
      headers.set("Authorization", `Bearer ${usedToken}`);
    }

    const fileBuffer = await resolveUploadBuffer(req.file, deps.isApprovedFilePath);
    if (!fileBuffer.ok) {
      return { ok: false, status: null, message: fileBuffer.message };
    }

    const mimeType = req.file.mimeType || "application/octet-stream";
    const fileName = sanitizeUploadFilename(req.file.name);
    const formData = new FormData();
    const byteCopy = new Uint8Array(fileBuffer.data.byteLength);
    byteCopy.set(fileBuffer.data);
    formData.append(req.fieldName || "file", new Blob([byteCopy], { type: mimeType }), fileName);

    if (req.fields) {
      for (const [key, value] of Object.entries(req.fields)) {
        if (value !== undefined && value !== null) {
          formData.append(key, String(value));
        }
      }
    }

    let response: Response;
    try {
      response = await fetchFn(target.targetUrl, {
        method: "POST",
        headers,
        body: formData,
        credentials: "omit",
        redirect: "manual",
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
    const parsedOutcome = tryParseJsonText(rawText);

    if (response.status === 401) {
      if (isAuthenticated && usedToken) {
        await handleUnauthorized(req.profileId, usedToken);
      }
      const message = extractErrorMessage(
        parsedOutcome.kind === "json" ? parsedOutcome.value : null,
        "登录状态已失效，请重新登录。",
      );
      return {
        ok: false,
        status: 401,
        message,
        ...(isAuthenticated ? { unauthorized: true } : {}),
      };
    }

    if (!response.ok) {
      const message = extractErrorMessage(
        parsedOutcome.kind === "json" ? parsedOutcome.value : null,
        `上传失败，服务端返回 ${response.status}。`,
      );
      return { ok: false, status: response.status, message };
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
  ): Promise<{ ok: true } | { ok: false; status: number | null; message: string; unauthorized?: boolean }> {
    const target = await validateProxyTarget({ ...req, authenticated: true }, deps.getProfile);
    if (!target.ok) {
      return { ok: false, status: null, message: target.message };
    }

    const usedToken = await deps.tokenStore.getToken(req.profileId);
    if (!usedToken) {
      return {
        ok: false,
        status: 401,
        message: "登录状态已失效，请重新登录。",
        unauthorized: true,
      };
    }

    const existing = activeStreams.get(req.streamId);
    if (existing) {
      activeStreams.delete(req.streamId);
      existing.abort();
    }

    const controller = new AbortController();
    activeStreams.set(req.streamId, controller);

    let response: Response;
    try {
      response = await fetchFn(target.targetUrl, {
        method: "POST",
        headers: {
          Accept: "text/event-stream",
          Authorization: `Bearer ${usedToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(req.body ?? {}),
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
      releaseStream(req.streamId, controller);
      await handleUnauthorized(req.profileId, usedToken);
      const rawText = await response.text().catch(() => "");
      const parsed = tryParseJsonText(rawText);
      const message = extractErrorMessage(
        parsed.kind === "json" ? parsed.value : null,
        "登录状态已失效，请重新登录。",
      );
      return { ok: false, status: 401, message, unauthorized: true };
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
      const message = extractErrorMessage(
        parsed.kind === "json" ? parsed.value : null,
        `发送失败，服务端返回 ${response.status}。`,
      );
      return { ok: false, status: response.status, message };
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
    signal?: AbortSignal;
  }): Promise<MediaFetchResult> {
    const rawUrl = typeof params.rawUrl === "string" ? params.rawUrl.trim() : "";
    if (!rawUrl || rawUrl.startsWith("//") || /[\x00-\x1f\x7f\\]/.test(rawUrl)) {
      return { ok: false, status: 400, message: "无效的媒体资源地址。" };
    }

    const profile = params.profileId ? await deps.getProfile?.(params.profileId) : null;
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

      const headers = new Headers();
      let usedToken: string | null = null;
      if (isSameOrigin && params.profileId) {
        usedToken = await deps.tokenStore.getToken(params.profileId);
        if (usedToken) {
          headers.set("Authorization", `Bearer ${usedToken}`);
        }
      }

      let upstream: Response;
      try {
        upstream = await fetchFn(currentUrl.toString(), {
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
        await handleUnauthorized(params.profileId, usedToken);
        return {
          ok: false,
          status: 401,
          message: "登录状态已失效，请重新登录。",
          unauthorized: true,
        };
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

    const profileId = parsedReq.searchParams.get("profileId")?.trim() ?? "";
    const rawUrl = parsedReq.searchParams.get("url")?.trim() ?? "";
    if (!rawUrl) {
      return new Response("Missing url parameter", { status: 400 });
    }

    const result = await fetchMedia({
      profileId,
      rawUrl,
      method: request.method,
      signal: request.signal,
    });

    if (!result.ok) {
      return new Response(result.message, { status: result.status });
    }

    const upstream = result.response;
    return new Response(upstream.body, {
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
    fetchMedia,
    handleMediaProtocol,
    activeStreamCount: () => activeStreams.size,
  };
}
