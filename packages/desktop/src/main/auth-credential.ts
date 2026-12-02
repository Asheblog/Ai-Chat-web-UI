import type { StoredAuthCredentials, TokenStore } from "./token-store";

export type AuthRouteKind = "login" | "register" | "refresh" | "logout";

const AUTH_ROUTE_MAP = new Map<string, AuthRouteKind>([
  ["/api/auth/login", "login"],
  ["/api/auth/register", "register"],
  ["/api/auth/refresh", "refresh"],
  ["/api/auth/logout", "logout"],
]);

/** 登录/注册/刷新是凭据进入主进程的唯一入口，响应中的明文 token / refreshToken 不得回传渲染进程。 */
const AUTH_CREDENTIAL_ROUTE_KINDS = new Set<AuthRouteKind>(["login", "register", "refresh"]);

function canonicalRoutePath(pathname: string): string {
  const collapsed = pathname.replace(/\/{2,}/g, "/");
  const withoutTrailing = collapsed.replace(/\/+$/, "");
  const anchored = withoutTrailing.startsWith("/") ? withoutTrailing : `/${withoutTrailing}`;
  return anchored.toLowerCase();
}

function decodePathname(pathname: string): string {
  try {
    return decodeURIComponent(pathname);
  } catch {
    return pathname;
  }
}

function stripBasePath(pathname: string, basePath: string): string | null {
  if (!basePath) return null;
  if (!pathname.toLowerCase().startsWith(basePath.toLowerCase())) return null;
  const relative = pathname.slice(basePath.length);
  return relative || null;
}

/**
 * 按规范化后的路由识别认证接口：忽略大小写、问号参数、尾斜杠、重复斜杠与百分号编码，
 * 同时按部署子路径剥离后的相对路径匹配。
 */
export function resolveAuthRoute(params: {
  endpoint: string;
  targetUrl: string;
}): AuthRouteKind | null {
  let targetPath: string;
  try {
    targetPath = new URL(params.targetUrl).pathname;
  } catch {
    return null;
  }

  let basePath = "";
  try {
    basePath = new URL(params.endpoint).pathname.replace(/\/+$/, "");
  } catch {
    // Endpoint validation already happened upstream; treat it as having no sub-path.
  }

  for (const pathname of new Set([targetPath, decodePathname(targetPath)])) {
    const direct = AUTH_ROUTE_MAP.get(canonicalRoutePath(pathname));
    if (direct) {
      return direct;
    }
    const relativePath = stripBasePath(pathname, basePath);
    if (relativePath) {
      const relative = AUTH_ROUTE_MAP.get(canonicalRoutePath(relativePath));
      if (relative) {
        return relative;
      }
    }
  }

  return null;
}

/**
 * 按规范化后的路由判定凭据路由（login/register/refresh），避免清理只覆盖一种请求拼写。
 */
export function isAuthCredentialRequest(params: { endpoint: string; targetUrl: string }): boolean {
  const route = resolveAuthRoute(params);
  return route !== null && AUTH_CREDENTIAL_ROUTE_KINDS.has(route);
}

export type AuthCredentialStore =
  | (Pick<TokenStore, "setCredentials"> & Partial<Pick<TokenStore, "setToken">>)
  | (Pick<TokenStore, "setToken"> & Partial<Pick<TokenStore, "setCredentials">>);

export type CapturedAuthCredential = {
  data: unknown;
  signedIn: boolean;
};

function readOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.trim().length > 0 ? value : null;
}

/**
 * 把响应里的明文 token 与 refreshToken 收进主进程凭据库，绝不回传渲染进程。
 * 没有可用档案 id 或缺少有效访问令牌时丢弃所有明文令牌并返回 signedIn: false。
 */
export async function captureAuthCredential(params: {
  profileId: string;
  data: unknown;
  tokenStore: AuthCredentialStore;
}): Promise<CapturedAuthCredential> {
  if (!params.data || typeof params.data !== "object" || Array.isArray(params.data)) {
    return { data: params.data, signedIn: false };
  }

  const { token, refreshToken, ...rest } = params.data as Record<string, unknown>;
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  const usableToken = typeof token === "string" && token.trim().length > 0;

  if (!usableToken || !profileId) {
    return { data: { ...rest, signedIn: false }, signedIn: false };
  }

  const credentials: StoredAuthCredentials = {
    accessToken: token,
    refreshToken: readOptionalString(refreshToken),
    accessExpiresAt: readOptionalString(rest.accessExpiresAt),
    refreshExpiresAt: readOptionalString(rest.refreshExpiresAt),
    sessionId: readOptionalString(rest.sessionId),
  };

  if (typeof params.tokenStore.setCredentials === "function") {
    await params.tokenStore.setCredentials(profileId, credentials);
  } else if (typeof params.tokenStore.setToken === "function") {
    await params.tokenStore.setToken(profileId, token);
  }

  return { data: { ...rest, signedIn: true }, signedIn: true };
}
