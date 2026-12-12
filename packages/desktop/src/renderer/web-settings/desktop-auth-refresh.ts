/**
 * Web 前端的 `@/lib/http/auth-refresh` 在桌面端的替代实现。
 *
 * 桌面端的令牌只在主进程 `safeStorage` 里，刷新入口是 IPC `ensureFreshSession`，
 * 绝不能像 Web 那样依赖 HttpOnly Cookie 发 `fetch('/api/auth/refresh')`。
 * 这里保持与 Web 完全一致的导出与语义，前端 `auth-store` / 拦截器无需改动。
 */

export type WebRefreshResult = "refreshed" | "unauthorized" | "transient_error";

export interface AuthRefreshAnnotatedError extends Error {
  status?: number;
  code?: string;
  authRefreshOutcome?: WebRefreshResult;
}

export type AuthFailureKind = "refresh" | "legacy" | "terminal" | "business" | "unknown";

const REFRESHABLE_AUTH_CODES = new Set([
  "AUTH_TOKEN_EXPIRED",
  "AUTH_TOKEN_INVALID",
  "AUTH_TOKEN_MISSING",
]);

const TERMINAL_AUTH_CODES = new Set([
  "AUTH_SESSION_REVOKED",
  "AUTH_REFRESH_INVALID",
  "AUTH_REFRESH_EXPIRED",
  "AUTH_ACCOUNT_DISABLED",
  "AUTH_ACCOUNT_PENDING",
]);

const BUSINESS_AUTH_CODES = new Set(["AUTH_PASSWORD_INCORRECT", "AUTH_INVALID_CREDENTIALS"]);

import { getDesktopWebSettingsRuntime } from "./runtime-context";

let authSessionGeneration = 0;

export const getAuthSessionGeneration = (): number => authSessionGeneration;

export function notifyAuthSessionChanged(): Promise<void> {
  authSessionGeneration += 1;
  return Promise.resolve();
}

export function classifyAuthFailureCode(code: unknown): AuthFailureKind {
  const normalized = typeof code === "string" ? code.trim() : "";
  if (!normalized) return "legacy";
  if (BUSINESS_AUTH_CODES.has(normalized)) return "business";
  if (TERMINAL_AUTH_CODES.has(normalized)) return "terminal";
  if (REFRESHABLE_AUTH_CODES.has(normalized)) return "refresh";
  return "unknown";
}

export function resolveApiBaseUrl(baseURL?: string): string {
  const raw =
    typeof baseURL === "string" && baseURL.trim().length > 0
      ? baseURL.trim()
      : "/api";
  return raw.replace(/\/+$/, "");
}

export function isTransientAuthRefreshError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { authRefreshOutcome?: unknown; code?: unknown };
  return (
    record.authRefreshOutcome === "transient_error" ||
    record.code === "AUTH_REFRESH_TRANSIENT_ERROR"
  );
}

function createAbortError(): Error {
  const err = new Error("Aborted");
  err.name = "AbortError";
  return err;
}

function createUnauthorizedError(code?: string): AuthRefreshAnnotatedError {
  const err: AuthRefreshAnnotatedError = new Error("Unauthorized");
  err.status = 401;
  err.authRefreshOutcome = "unauthorized";
  if (code) err.code = code;
  return err;
}

function createTransientRefreshError(): AuthRefreshAnnotatedError {
  const err: AuthRefreshAnnotatedError = new Error("登录状态刷新暂时失败，请稍后重试");
  err.status = 503;
  err.code = "AUTH_REFRESH_TRANSIENT_ERROR";
  err.authRefreshOutcome = "transient_error";
  return err;
}

function readProfileId(): string {
  return getDesktopWebSettingsRuntime().profileId?.trim() ?? "";
}

/** 桌面端刷新交给主进程：单飞、并发宽限与重放吊销都在 apiProxy 内实现。 */
export async function refreshWebSession(_baseURL?: string): Promise<WebRefreshResult> {
  const profileId = readProfileId();
  const ensureFreshSession = window.aichatDesktop?.auth?.ensureFreshSession;
  if (!profileId || typeof ensureFreshSession !== "function") {
    return "transient_error";
  }
  try {
    const result = await ensureFreshSession(profileId);
    if (!result) return "transient_error";
    if (result.status === "fresh" || result.status === "refreshed") return "refreshed";
    if (result.status === "unauthorized") return "unauthorized";
    if (result.status === "skipped") return "transient_error";
    return "transient_error";
  } catch {
    return "transient_error";
  }
}

async function readFailureCode(response: Response): Promise<string | undefined> {
  try {
    if (typeof response.clone !== "function") return undefined;
    const contentType = response.headers?.get?.("content-type") || "";
    if (!contentType.toLowerCase().includes("application/json")) return undefined;
    const payload = (await response.clone().json()) as { code?: unknown } | null;
    return payload && typeof payload === "object" && typeof payload.code === "string"
      ? payload.code
      : undefined;
  } catch {
    return undefined;
  }
}

export interface FetchWithAuthRefreshOptions {
  baseURL?: string;
  onUnauthorized?: () => void;
  signal?: AbortSignal;
}

/**
 * 桌面端没有 Cookie 会话，401 也已经在主进程里统一处理并广播；
 * 这里只保留与 Web 相同的签名，确保调用点无需分叉。
 */
export async function fetchWithWebAuthRefresh(
  execute: () => Promise<Response>,
  options?: FetchWithAuthRefreshOptions,
): Promise<Response> {
  const generation = getAuthSessionGeneration();
  const response = await execute();
  if (options?.signal?.aborted) {
    throw createAbortError();
  }
  if (generation !== getAuthSessionGeneration()) {
    return response;
  }
  if (response.status !== 401 && response.status !== 403 && response.status !== 423) {
    return response;
  }
  const code = await readFailureCode(response);
  if (classifyAuthFailureCode(code) === "terminal") {
    options?.onUnauthorized?.();
    throw createUnauthorizedError(code);
  }
  return response;
}

export function resetWebRefreshStateForTests(): void {
  authSessionGeneration = 0;
}

export { createTransientRefreshError };
