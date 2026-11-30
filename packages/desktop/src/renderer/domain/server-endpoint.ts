import type { ProbeHealthResult } from "../../shared/ipc-contract";
import type { BrandingInfo } from "../../shared/types";

const HEALTH_PATH = "/api/settings/health";
const HEALTH_CHECK_TIMEOUT_MS = 8000;

export type EndpointProtocol = "https" | "http";
export const DEFAULT_ENDPOINT_PROTOCOL: EndpointProtocol = "https";

const HTTP_SCHEME_EXTRACT_PATTERN = /^(https?):\/\/(.*)$/i;
const EXPLICIT_SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

export type EndpointValidationResult =
  | { ok: true; endpoint: string }
  | { ok: false; message: string };

export type HealthCheckResult =
  | {
      ok: true;
      endpoint: string;
      allowInsecure?: boolean;
      branding?: BrandingInfo | null;
    }
  | { ok: false; message: string; kind?: string };

type HealthResponse = {
  success?: boolean;
  error?: string;
  data?: {
    status?: string;
  };
};

export function extractProtocolFromInput(
  input: string,
): { protocol: EndpointProtocol; hostInput: string } | null {
  const match = HTTP_SCHEME_EXTRACT_PATTERN.exec(input.trim());
  if (!match) {
    return null;
  }
  return {
    protocol: match[1].toLowerCase() as EndpointProtocol,
    hostInput: match[2],
  };
}

export function parseEndpointInput(
  value: string,
  fallbackProtocol: EndpointProtocol = DEFAULT_ENDPOINT_PROTOCOL,
): { protocol: EndpointProtocol; hostInput: string } {
  const trimmed = value.trim();
  if (!trimmed) {
    return { protocol: fallbackProtocol, hostInput: "" };
  }

  const extracted = extractProtocolFromInput(trimmed);
  if (extracted) {
    return {
      protocol: extracted.protocol,
      hostInput: extracted.hostInput.replace(/\/+$/, ""),
    };
  }

  return {
    protocol: fallbackProtocol,
    hostInput: trimmed,
  };
}

export function composeServerEndpointInput(
  protocol: EndpointProtocol,
  hostInput: string,
): string {
  const trimmed = hostInput.trim();
  if (!trimmed) {
    return "";
  }
  if (EXPLICIT_SCHEME_PATTERN.test(trimmed)) {
    return trimmed;
  }
  const stripped = trimmed.replace(/^\/+/, "");
  if (!stripped) {
    return "";
  }
  return `${protocol}://${stripped}`;
}

export function normalizeServerEndpoint(input: string): EndpointValidationResult {
  const trimmed = input.trim();
  if (!trimmed) return { ok: false, message: "请输入 AIChat 服务端地址。" };
  const invalidMessage = "地址格式不正确，请输入完整的 http:// 或 https:// 地址。";
  if (/[\t\r\n\\]/.test(trimmed) || /^https?:\/(?!\/)/i.test(trimmed)) {
    return { ok: false, message: invalidMessage };
  }
  return normalizeEndpointUrl(trimmed, invalidMessage, true);
}

export function resolveEndpointDraft(protocol: EndpointProtocol, hostInput: string): EndpointValidationResult {
  const candidate = composeServerEndpointInput(protocol, hostInput);
  if (!candidate) return { ok: false, message: "请输入域名或服务器地址。" };
  const invalidMessage = "地址格式不正确，请输入有效的域名、IP 或端口（如 chat.example.com）。";
  if (/[\t\r\n\\]/.test(candidate) || /^https?:\/(?!\/)/i.test(hostInput.trim())) {
    return { ok: false, message: invalidMessage };
  }
  return normalizeEndpointUrl(candidate, invalidMessage, true);
}

function normalizeEndpointUrl(
  candidate: string,
  invalidMessage: string,
  rejectCredentials: boolean,
): EndpointValidationResult {
  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return { ok: false, message: invalidMessage };
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return { ok: false, message: "服务端地址只支持 http:// 或 https://。" };
  }

  if (!parsed.hostname) {
    return { ok: false, message: "服务端地址缺少主机名。" };
  }

  if (rejectCredentials && (parsed.username || parsed.password)) {
    return { ok: false, message: "服务端地址不能包含用户名或密码，请在连接后登录。" };
  }

  parsed.pathname = parsed.pathname.replace(/\/+$/, "");
  parsed.search = "";
  parsed.hash = "";

  return {
    ok: true,
    endpoint: parsed.toString().replace(/\/+$/, ""),
  };
}

export function buildHealthCheckUrl(endpoint: string): string {
  return `${endpoint}${HEALTH_PATH}`;
}

export async function checkServerHealth(
  endpoint: string,
  probeFn?: (target: string, options?: { allowInsecure?: boolean }) => Promise<ProbeHealthResult>,
  options?: { allowInsecure?: boolean },
): Promise<HealthCheckResult> {
  const validation = normalizeServerEndpoint(endpoint);
  if (!validation.ok) {
    return validation;
  }

  const serversBridge =
    !probeFn && typeof window !== "undefined" ? window.aichatDesktop?.servers : undefined;

  if (probeFn || serversBridge?.probeHealth) {
    try {
      const result = probeFn
        ? options
          ? await probeFn(validation.endpoint, options)
          : await probeFn(validation.endpoint)
        : options
          ? await serversBridge!.probeHealth(validation.endpoint, options)
          : await serversBridge!.probeHealth(validation.endpoint);
      if (!result.ok) {
        return { ok: false, message: result.message, kind: result.kind };
      }
      return {
        ok: true,
        endpoint: result.endpoint,
        allowInsecure: result.allowInsecure,
        ...(result.branding !== undefined ? { branding: result.branding } : {}),
      };
    } catch (error) {
      return {
        ok: false,
        message:
          error instanceof Error && error.message
            ? error.message
            : "无法连接服务端，请确认地址、端口和网络可达。",
      };
    }
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), HEALTH_CHECK_TIMEOUT_MS);

  try {
    const response = await fetch(buildHealthCheckUrl(validation.endpoint), {
      headers: {
        Accept: "application/json",
      },
      signal: controller.signal,
    });

    let body: HealthResponse | null = null;
    try {
      body = (await response.json()) as HealthResponse;
    } catch {
      body = null;
    }

    if (!response.ok) {
      return {
        ok: false,
        message: body?.error ?? `连接失败，服务端返回 ${response.status}。`,
      };
    }

    if (
      body?.success !== true ||
      (body.data?.status !== undefined && body.data.status !== "healthy")
    ) {
      return {
        ok: false,
        message: body?.error ?? "服务端响应无法确认健康状态。",
      };
    }

    return { ok: true, endpoint: validation.endpoint };
  } catch (error) {
    const isAbort = error instanceof Error && error.name === "AbortError";
    return {
      ok: false,
      message: isAbort
        ? "连接超时，请确认服务端地址和网络。"
        : "无法连接服务端，请确认地址、端口和网络可达。",
    };
  } finally {
    clearTimeout(timeout);
  }
}
