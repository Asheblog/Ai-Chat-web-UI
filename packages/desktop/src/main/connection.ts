import type { ProbeHealthResult } from "../shared/ipc-contract";
import type { BrandingInfo } from "../shared/types";

export const DEFAULT_HEALTH_TIMEOUT_MS = 8000;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

const EXPLICIT_HIERARCHICAL_SCHEME_RE = /^[a-z][a-z0-9+.-]*:\/\//i;
const NON_HTTP_OPAQUE_SCHEME_RE = /^[a-z][a-z0-9+.-]*:(?!\d+(?:[/?#]|$))/i;
const SINGLE_SLASH_HTTP_RE = /^https?:\/(?!\/)/i;
const CERTIFICATE_ERROR_RE =
  /ERR_CERT|ERR_SSL|CERT_|SELF_SIGNED_CERT|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT|DEPTH_ZERO_SELF_SIGNED_CERT/i;

export type ParsedServerEndpoint =
  | {
      ok: true;
      endpoint: string;
      origin: string;
      insecure: boolean;
      url: URL;
    }
  | {
      ok: false;
      kind: "invalid";
      message: string;
    };

export type ProbeServerHealthOptions = {
  fetch?: typeof globalThis.fetch;
  allowInsecure?: boolean;
  confirmInsecure?: (endpoint: string) => Promise<boolean> | boolean;
  timeoutMs?: number;
};

export function isLoopbackHost(hostname: string): boolean {
  if (typeof hostname !== "string") return false;
  return LOOPBACK_HOSTS.has(hostname.trim().toLowerCase());
}

export function parseServerEndpoint(input: unknown): ParsedServerEndpoint {
  const raw = typeof input === "string" ? input.trim() : "";
  if (!raw) {
    return { ok: false, kind: "invalid", message: "请输入 AIChat 服务端地址。" };
  }

  if (/[\s\\\x00-\x1f\x7f]/.test(raw) || raw.startsWith("//") || SINGLE_SLASH_HTTP_RE.test(raw)) {
    return {
      ok: false,
      kind: "invalid",
      message: "地址格式不正确，请输入有效的 http:// 或 https:// 地址。",
    };
  }

  let candidate: string;
  if (EXPLICIT_HIERARCHICAL_SCHEME_RE.test(raw)) {
    candidate = raw;
  } else if (NON_HTTP_OPAQUE_SCHEME_RE.test(raw)) {
    return { ok: false, kind: "invalid", message: "服务端地址只支持 http:// 或 https://。" };
  } else {
    candidate = `https://${raw.replace(/^\/+/, "")}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return {
      ok: false,
      kind: "invalid",
      message: "地址格式不正确，请输入有效的域名、IP 或端口（如 chat.example.com）。",
    };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, kind: "invalid", message: "服务端地址只支持 http:// 或 https://。" };
  }

  if (!parsed.hostname) {
    return { ok: false, kind: "invalid", message: "服务端地址缺少主机名。" };
  }

  const afterScheme = candidate.replace(/^https?:\/\//i, "");
  const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
  if (parsed.username || parsed.password || authority.includes("@")) {
    return {
      ok: false,
      kind: "invalid",
      message: "服务端地址不能包含用户名或密码，请在连接后登录。",
    };
  }

  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  parsed.search = "";
  parsed.hash = "";

  const endpoint = parsed.toString().replace(/\/+$/, "");
  const insecure = parsed.protocol === "http:" && !isLoopbackHost(parsed.hostname);

  return {
    ok: true,
    endpoint,
    origin: parsed.origin,
    insecure,
    url: parsed,
  };
}

export function externalWebUrl(value: unknown): URL | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /[\x00-\x1f\x7f\\]/.test(trimmed)) return null;

  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    const afterScheme = trimmed.replace(/^https?:\/\//i, "");
    const authority = afterScheme.split(/[/?#]/, 1)[0] ?? "";
    if (parsed.username || parsed.password || authority.includes("@")) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isCertificateError(error: unknown): boolean {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 6 && current != null; depth += 1) {
    if (typeof current === "string") {
      parts.push(current);
      break;
    }
    if (current instanceof Error) {
      parts.push(current.name, current.message);
    } else if (typeof current !== "object") {
      parts.push(String(current));
      break;
    }
    if (typeof current === "object") {
      const record = current as { code?: unknown; message?: unknown; cause?: unknown };
      if (typeof record.code === "string") parts.push(record.code);
      if (typeof record.message === "string") parts.push(record.message);
      current = record.cause;
    }
  }
  return CERTIFICATE_ERROR_RE.test(parts.join(" "));
}

type HealthEnvelope = {
  success?: unknown;
  error?: unknown;
  data?: {
    status?: unknown;
    database?: unknown;
  } | null;
};

type BrandingEnvelope = {
  success?: unknown;
  data?: unknown;
};

async function fetchBrandingBestEffort(
  fetchFn: typeof globalThis.fetch,
  endpoint: string,
  timeoutMs: number,
): Promise<BrandingInfo | null> {
  try {
    const response = await fetchFn(`${endpoint}/api/settings/branding`, {
      method: "GET",
      credentials: "omit",
      redirect: "manual",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(Math.min(timeoutMs, 4000)),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as BrandingEnvelope | null;
    if (
      body?.success === true &&
      body.data &&
      typeof body.data === "object" &&
      !Array.isArray(body.data)
    ) {
      return body.data as BrandingInfo;
    }
    return null;
  } catch {
    return null;
  }
}

export async function probeServerHealth(
  input: string,
  options: ProbeServerHealthOptions = {},
): Promise<ProbeHealthResult> {
  const parsed = parseServerEndpoint(input);
  if (!parsed.ok) {
    return {
      ok: false,
      kind: "invalid",
      message: parsed.message,
    };
  }

  const { endpoint, insecure } = parsed;
  let allowInsecure = Boolean(options.allowInsecure);

  if (insecure && !allowInsecure) {
    if (options.confirmInsecure) {
      const confirmed = await options.confirmInsecure(endpoint);
      if (confirmed) {
        allowInsecure = true;
      } else {
        return {
          ok: false,
          kind: "insecure",
          message: "已取消连接到未加密的 HTTP 服务端。",
          endpoint,
        };
      }
    } else {
      return {
        ok: false,
        kind: "insecure",
        message: "此服务器使用未加密的 HTTP 连接，继续前需要明确确认。",
        endpoint,
      };
    }
  }

  const fetchFn = options.fetch ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;

  try {
    const response = await fetchFn(`${endpoint}/api/settings/health`, {
      method: "GET",
      credentials: "omit",
      redirect: "manual",
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });

    if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400)) {
      return {
        ok: false,
        kind: "not-aichat",
        message: "服务端返回了重定向，请确认访问地址及部署子路径是否正确。",
        endpoint,
      };
    }

    if (response.status >= 500) {
      return {
        ok: false,
        kind: "unreachable",
        message: `服务端暂时不可用（HTTP ${response.status}），请稍后重试。`,
        endpoint,
      };
    }

    if (!response.ok) {
      return {
        ok: false,
        kind: "not-aichat",
        message: `未检测到 AIChat 服务端接口（HTTP ${response.status}）。`,
        endpoint,
      };
    }

    let body: HealthEnvelope | null = null;
    try {
      body = (await response.json()) as HealthEnvelope;
    } catch {
      return {
        ok: false,
        kind: "not-aichat",
        message: "服务端返回的健康检查数据不是有效的 JSON。",
        endpoint,
      };
    }

    if (!body || typeof body !== "object" || body.success !== true) {
      if (body?.data && typeof body.data === "object" && body.data.status === "unhealthy") {
        return {
          ok: false,
          kind: "unreachable",
          message:
            typeof body.error === "string" && body.error
              ? body.error
              : "服务端状态异常，请稍后重试。",
          endpoint,
        };
      }
      return {
        ok: false,
        kind: "not-aichat",
        message:
          typeof body?.error === "string" && body.error
            ? body.error
            : "服务端响应无法确认为有效的 AIChat 实例。",
        endpoint,
      };
    }

    if (
      body.data &&
      typeof body.data === "object" &&
      "status" in body.data &&
      body.data.status !== undefined &&
      body.data.status !== "healthy"
    ) {
      return {
        ok: false,
        kind: "unreachable",
        message: "服务端报告当前处于非健康状态，请稍后重试。",
        endpoint,
      };
    }

    const branding = await fetchBrandingBestEffort(fetchFn, endpoint, timeoutMs);

    return {
      ok: true,
      endpoint,
      ...(insecure && allowInsecure ? { allowInsecure: true } : {}),
      branding,
    };
  } catch (error) {
    if (isCertificateError(error)) {
      return {
        ok: false,
        kind: "certificate",
        message: "服务端 HTTPS 证书无效或不受信任，请检查证书配置。",
        endpoint,
      };
    }

    if (error instanceof SyntaxError) {
      return {
        ok: false,
        kind: "not-aichat",
        message: "服务端返回了无法解析的响应格式。",
        endpoint,
      };
    }

    const isTimeout =
      error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
    return {
      ok: false,
      kind: "unreachable",
      message: isTimeout
        ? "连接超时，请确认服务端地址和网络。"
        : "无法连接服务端，请确认地址、端口和网络可达。",
      endpoint,
    };
  }
}
