import type { TokenStore } from "./token-store";

/** 登录/注册是凭据进入主进程的唯一入口，响应中的明文 token 不得回传渲染进程。 */
const AUTH_CREDENTIAL_ROUTES = new Set(["/api/auth/login", "/api/auth/register"]);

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
 * 按规范化后的路由判定凭据路由：忽略大小写、问号参数、尾斜杠、重复斜杠与百分号编码，
 * 同时按部署子路径剥离后的相对路径匹配，避免清理只覆盖一种请求拼写。
 */
export function isAuthCredentialRequest(params: { endpoint: string; targetUrl: string }): boolean {
  let targetPath: string;
  try {
    targetPath = new URL(params.targetUrl).pathname;
  } catch {
    return false;
  }

  let basePath = "";
  try {
    basePath = new URL(params.endpoint).pathname.replace(/\/+$/, "");
  } catch {
    // Endpoint validation already happened upstream; treat it as having no sub-path.
  }

  for (const pathname of new Set([targetPath, decodePathname(targetPath)])) {
    if (AUTH_CREDENTIAL_ROUTES.has(canonicalRoutePath(pathname))) {
      return true;
    }
    const relativePath = stripBasePath(pathname, basePath);
    if (relativePath && AUTH_CREDENTIAL_ROUTES.has(canonicalRoutePath(relativePath))) {
      return true;
    }
  }

  return false;
}

export type AuthCredentialStore = Pick<TokenStore, "setToken">;

export type CapturedAuthCredential = {
  data: unknown;
  signedIn: boolean;
};

/**
 * 把响应里的明文 token 收进主进程凭据库，并只把 user 与 signedIn 交还给渲染进程。
 * 没有可用档案 id 时丢弃 token，绝不落到渲染进程。
 */
export async function captureAuthCredential(params: {
  profileId: string;
  data: unknown;
  tokenStore: AuthCredentialStore;
}): Promise<CapturedAuthCredential> {
  if (!params.data || typeof params.data !== "object" || Array.isArray(params.data)) {
    return { data: params.data, signedIn: false };
  }

  const { token, ...rest } = params.data as Record<string, unknown>;
  const profileId = typeof params.profileId === "string" ? params.profileId.trim() : "";
  const usableToken = typeof token === "string" && token.trim().length > 0;

  if (!usableToken || !profileId) {
    return { data: { ...rest, signedIn: false }, signedIn: false };
  }

  await params.tokenStore.setToken(profileId, token);
  return { data: { ...rest, signedIn: true }, signedIn: true };
}
