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
  | { ok: true; endpoint: string }
  | { ok: false; message: string };

type HealthResponse = {
  success?: boolean;
  error?: string;
  data?: {
    status?: string;
  };
};

/**
 * 从输入开头识别显式 http:// 或 https:// 协议前缀，用于输入或粘贴完整 URL 时自动切换协议并剥离前缀。
 */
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

/**
 * 将完整服务端地址拆分为协议与域名/路径草稿，供协议选择器与域名输入框回填。
 */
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

/**
 * 将选定协议与主机输入拼接为完整 URL；若已含显式 scheme 则原样保留以便后续协议校验拒绝不支持的协议。
 */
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
  return normalizeEndpointUrl(trimmed, "地址格式不正确，请输入完整的 http:// 或 https:// 地址。", false);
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

function normalizeEndpointUrl(candidate: string, invalidMessage: string, rejectCredentials: boolean): EndpointValidationResult {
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

export function buildHealthCheckUrl(endpoint: string) {
  return `${endpoint}${HEALTH_PATH}`;
}

export async function checkServerHealth(endpoint: string): Promise<HealthCheckResult> {
  const validation = normalizeServerEndpoint(endpoint);

  if (!validation.ok) {
    return validation;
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

    if (body?.success !== true) {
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
