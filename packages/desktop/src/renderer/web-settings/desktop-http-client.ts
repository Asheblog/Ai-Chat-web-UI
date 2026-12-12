import axios, {
  AxiosError,
  AxiosHeaders,
  type AxiosAdapter,
  type AxiosRequestConfig,
  type AxiosResponse,
  type InternalAxiosRequestConfig,
} from "axios";
import type {
  ProxyRequest,
  ProxyResponse,
  ProxyUploadFile,
  ProxyUploadRequest,
} from "../../shared/ipc-contract";
import { getDesktopWebSettingsRuntime } from "./runtime-context";

/**
 * Web 前端（`@/lib/api`）的统一 HTTP 客户端在桌面端的实现。
 *
 * 前端所有 API 模块都继续用 axios 写业务代码，这里只替换 adapter：
 * - 请求交给主进程 `apiProxy`（绕过渲染进程 CORS、令牌不出主进程，见 ADR 0053）；
 * - 响应按 axios 语义还原（含 blob / 错误体），前端调用点零改动。
 */

const SAFE_HEADER_NAMES = new Set([
  "accept",
  "accept-language",
  "content-type",
  "x-client-type",
  "x-device-name",
]);

function toAbsolutePath(config: AxiosRequestConfig): string {
  const base = typeof config.baseURL === "string" ? config.baseURL.replace(/\/+$/, "") : "";
  const url = typeof config.url === "string" ? config.url : "";
  // 已带 base 前缀（或本身就是 base）时不再重复拼接，避免 `/api/api/...`。
  const alreadyPrefixed =
    Boolean(base) && (url === base || url.startsWith(`${base}/`));
  const joined = alreadyPrefixed
    ? url
    : `${base}/${url}`.replace(/\/{2,}/g, "/");
  const withSlash = joined.startsWith("/") ? joined : `/${joined}`;

  const params = config.params as Record<string, unknown> | undefined;
  if (!params || typeof params !== "object") {
    return withSlash;
  }
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item === undefined || item === null) continue;
        search.append(key, String(item));
      }
    } else {
      search.append(key, String(value));
    }
  }
  const query = search.toString();
  if (!query) return withSlash;
  return `${withSlash}${withSlash.includes("?") ? "&" : "?"}${query}`;
}

function pickSafeHeaders(config: AxiosRequestConfig): Record<string, string> | undefined {
  const raw = config.headers;
  if (!raw) return undefined;
  // AxiosHeaders 只提供 toJSON() / Symbol.iterator，没有 entries()。
  const headers = new AxiosHeaders(raw as never).toJSON();
  const picked: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (!SAFE_HEADER_NAMES.has(name.toLowerCase())) continue;
    if (value === undefined || value === null) continue;
    const text = (Array.isArray(value) ? value.join(", ") : String(value)).trim();
    if (!text) continue;
    picked[name] = text;
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

/** axios 默认会把对象序列化成字符串；主进程只接受结构化 body。 */
function parseRequestBody(data: unknown): unknown {
  if (typeof data !== "string") return data;
  const trimmed = data.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed) as unknown;
  } catch {
    return data;
  }
}

type FormDataPart = {
  files: ProxyUploadFile[];
  fieldEntries: Array<[string, string]>;
};

/** 读取 Blob 字节：优先 arrayBuffer()，旧环境（jsdom / 老版本 Chromium）回退 FileReader。 */
async function readBlobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") {
    return new Uint8Array(await blob.arrayBuffer());
  }
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as ArrayBuffer);
    reader.onerror = () => reject(reader.error ?? new Error("读取文件内容失败。"));
    reader.readAsArrayBuffer(blob);
  });
  return new Uint8Array(buffer);
}

async function splitFormData(formData: FormData): Promise<FormDataPart> {
  const files: ProxyUploadFile[] = [];
  const fieldEntries: Array<[string, string]> = [];

  for (const [fieldName, rawValue] of formData.entries()) {
    if (typeof rawValue === "string") {
      fieldEntries.push([fieldName, rawValue]);
      continue;
    }
    const blob = rawValue as Blob;
    const bytes = await readBlobBytes(blob);
    const named = rawValue as Blob & { name?: string };
    files.push({
      fieldName,
      name: typeof named.name === "string" && named.name ? named.name : fieldName || "upload.bin",
      mimeType: blob.type || "application/octet-stream",
      bytes,
    });
  }

  return { files, fieldEntries };
}

function buildErrorData(
  result: Extract<ProxyResponse, { ok: false }>,
  wantsBlob: boolean,
): unknown {
  const fallbackBody =
    result.rawBody ??
    ({ success: false, error: result.message, ...(result.code ? { code: result.code } : {}) } as const);

  if (!wantsBlob) {
    return fallbackBody;
  }
  // 前端导出逻辑会判断 `data instanceof Blob && data.type.includes('json')`。
  const json = typeof fallbackBody === "string" ? JSON.stringify({ error: fallbackBody }) : JSON.stringify(fallbackBody);
  return new Blob([json], { type: "application/json" });
}

function buildAxiosError(
  result: Extract<ProxyResponse, { ok: false }>,
  config: InternalAxiosRequestConfig,
  wantsBlob: boolean,
): AxiosError {
  const hasStatus = typeof result.status === "number";
  const error = new AxiosError(
    result.message,
    result.code ?? (hasStatus ? `HTTP_${result.status}` : AxiosError.ERR_NETWORK),
    config,
    undefined,
    hasStatus
      ? ({
          data: buildErrorData(result, wantsBlob),
          status: result.status as number,
          statusText: "",
          headers: result.contentType
            ? ({ "content-type": result.contentType } as AxiosResponse["headers"])
            : ({} as AxiosResponse["headers"]),
          config,
        } as AxiosResponse)
      : undefined,
  );
  return error;
}

function buildResponse(
  result: Extract<ProxyResponse, { ok: true }>,
  config: InternalAxiosRequestConfig,
  wantsBlob: boolean,
): AxiosResponse {
  const data = wantsBlob
    ? (() => {
        const source = result.data as Uint8Array;
        // 复制到独立 ArrayBuffer：TS 5.9 的 BlobPart 不接受 SharedArrayBuffer 视图。
        const copy = new Uint8Array(source.byteLength);
        copy.set(source);
        return new Blob([copy], {
          type: result.contentType || "application/octet-stream",
        });
      })()
    : result.data;
  return {
    data,
    status: result.status,
    statusText: "",
    headers: (result.contentType
      ? { "content-type": result.contentType }
      : {}) as AxiosResponse["headers"],
    config,
  };
}

function missingRuntimeError(config: InternalAxiosRequestConfig): AxiosError {
  return new AxiosError(
    "尚未连接到服务器，请先完成服务器配置与登录。",
    AxiosError.ERR_BAD_REQUEST,
    config,
  );
}

export const desktopApiAdapter: AxiosAdapter = async (config) => {
  const requestConfig = config as InternalAxiosRequestConfig;
  const runtime = getDesktopWebSettingsRuntime();
  const endpoint = runtime.endpoint;
  const profileId = runtime.profileId;
  const bridge = window.aichatDesktop?.api;
  if (!endpoint || !profileId || !bridge) {
    throw missingRuntimeError(requestConfig);
  }

  const path = toAbsolutePath(requestConfig);
  const method = (requestConfig.method ?? "get").toUpperCase();
  const allowInsecure = runtime.allowInsecure;
  const timeoutMs =
    typeof requestConfig.timeout === "number" && requestConfig.timeout > 0
      ? requestConfig.timeout
      : undefined;
  const wantsBlob = requestConfig.responseType === "blob";

  if (typeof FormData !== "undefined" && requestConfig.data instanceof FormData) {
    const { files, fieldEntries } = await splitFormData(requestConfig.data);
    const payload: ProxyUploadRequest = {
      profileId,
      endpoint,
      path,
      files,
      fieldEntries,
      authenticated: true,
      allowInsecure,
      rawEnvelope: true,
      ...(timeoutMs ? { timeoutMs } : {}),
    };
    const totalBytes =
      files.reduce((sum, item) => sum + (item.bytes?.byteLength ?? 0), 0) || files.length;
    requestConfig.onUploadProgress?.({ loaded: 0, total: totalBytes, bytes: 0 } as never);
    const result = await bridge.uploadMultipart(payload);
    if (!result.ok) {
      throw buildAxiosError(result, requestConfig, false);
    }
    requestConfig.onUploadProgress?.({
      loaded: totalBytes,
      total: totalBytes,
      bytes: totalBytes,
    } as never);
    return buildResponse(result, requestConfig, false);
  }

  const payload: ProxyRequest = {
    profileId,
    endpoint,
    path,
    method: method as ProxyRequest["method"],
    body: parseRequestBody(requestConfig.data),
    authenticated: true,
    headers: pickSafeHeaders(requestConfig),
    allowInsecure,
    rawEnvelope: true,
    responseType: wantsBlob ? "binary" : "json",
    ...(timeoutMs ? { timeoutMs } : {}),
  };

  const result = await bridge.request(payload);
  if (!result.ok) {
    throw buildAxiosError(result, requestConfig, wantsBlob);
  }
  return buildResponse(result, requestConfig, wantsBlob);
};

export const apiHttpClient = axios.create({
  baseURL: "/api",
  adapter: desktopApiAdapter,
  headers: { "Content-Type": "application/json" },
  withCredentials: false,
  timeout: 30_000,
  /**
   * axios 默认在 `Content-Type: application/json` 下把 FormData 序列化成 JSON，
   * 会直接摧毁文件字节。这里对 FormData 透传（交给 adapter 拆成多文件上传），
   * 其余类型继续走 axios 默认序列化。
   */
  transformRequest: [
    function formDataPassthrough(data, headers) {
      if (typeof FormData !== "undefined" && data instanceof FormData) {
        // 让浏览器/Electron 自己填 multipart 边界，不要留下 application/json。
        headers?.set("Content-Type", undefined);
        return data;
      }
      const defaults = axios.defaults.transformRequest;
      const chain = Array.isArray(defaults) ? defaults : defaults ? [defaults] : [];
      let value: unknown = data;
      for (const transform of chain) {
        value = (transform as (this: unknown, body: unknown, hdrs: unknown) => unknown).call(this, value, headers);
      }
      return value;
    },
  ],
});

/**
 * Web 端 401 会整页跳转登录页；桌面端由主进程统一广播 `AUTH_UNAUTHORIZED`，
 * `App.tsx` 负责清理会话并切回登录界面，这里保持 no-op。
 */
export function handleUnauthorizedRedirect(): void {}

/** 供测试重置 axios 实例状态。 */
export function resetDesktopHttpClientForTests(): void {
  apiHttpClient.defaults.adapter = desktopApiAdapter;
}
