import * as SecureStore from "expo-secure-store";

import type { StoredAuthCredentials } from "../auth-types";
import { loadServerEndpoint } from "../server-endpoint-storage";
import { normalizeServerEndpointKey } from "./server-identity";

export type { StoredAuthCredentials };

const LEGACY_AUTH_TOKEN_KEY = "aichat.authToken";

type StoredCredentialsEnvelopeV2 = {
  v: 2;
  accessToken: string;
  refreshToken: string | null;
  accessExpiresAt: string | null;
  refreshExpiresAt: string | null;
  sessionId: string | null;
};

export type LoadAuthCredentialsResult =
  | { status: "found"; credentials: StoredAuthCredentials }
  | { status: "missing" }
  | { status: "error"; error: unknown };

function buildScopedTokenKey(profileId: string): string {
  const sanitized = profileId.replace(/[^a-zA-Z0-9._-]/g, "_").slice(0, 64);
  return `aichat.authToken.${sanitized || "default"}`;
}

function normalizeOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function serializeCredentials(creds: StoredAuthCredentials): string {
  const envelope: StoredCredentialsEnvelopeV2 = {
    v: 2,
    accessToken: creds.accessToken,
    refreshToken: normalizeOptionalString(creds.refreshToken),
    accessExpiresAt: normalizeOptionalString(creds.accessExpiresAt),
    refreshExpiresAt: normalizeOptionalString(creds.refreshExpiresAt),
    sessionId: normalizeOptionalString(creds.sessionId),
  };
  return JSON.stringify(envelope);
}

function parseStoredCredentials(raw: string | null): StoredAuthCredentials | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }

  if (trimmed.startsWith("{")) {
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown> | null;
      if (
        !parsed ||
        typeof parsed !== "object" ||
        Array.isArray(parsed) ||
        typeof parsed.accessToken !== "string" ||
        !parsed.accessToken.trim()
      ) {
        return null;
      }
      return {
        accessToken: parsed.accessToken,
        refreshToken: normalizeOptionalString(parsed.refreshToken),
        accessExpiresAt: normalizeOptionalString(parsed.accessExpiresAt),
        refreshExpiresAt: normalizeOptionalString(parsed.refreshExpiresAt),
        sessionId: normalizeOptionalString(parsed.sessionId),
      };
    } catch {
      return null;
    }
  }

  // 兼容旧版直接存放原始 JWT 字符串的槽位。
  return {
    accessToken: raw,
    refreshToken: null,
    accessExpiresAt: null,
    refreshExpiresAt: null,
    sessionId: null,
  };
}

async function readScopedCredentialsUnlocked(
  profileId: string,
): Promise<StoredAuthCredentials | null> {
  const raw = await SecureStore.getItemAsync(buildScopedTokenKey(profileId));
  return parseStoredCredentials(raw);
}

/**
 * 凭证槽位的串行队列。所有读取、保存、刷新更新、清除与旧 token 认领均排队执行，
 * 既避免“读-比较-删”被并发登录保存打断（TOCTOU），也避免冷启动/切站读取越过尚未落盘的写操作。
 * 队列本身永远 resolve，单个任务失败只影响它自己的返回值。
 */
let authStoreQueue: Promise<unknown> = Promise.resolve();

function withAuthStore<T>(task: () => Promise<T>): Promise<T> {
  const result = authStoreQueue.then(task, task);
  authStoreQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/**
 * 旧版只有一个服务器地址，token 存在无作用域的固定 key 下。
 * 只有当地址与目标服务器一致时才认领它，避免把上一台服务器的凭证交给新服务器。
 * 调用时已持有存储队列。
 */
async function adoptLegacyCredentialsUnlocked(
  profileId: string,
  expectedEndpoint: string,
): Promise<StoredAuthCredentials | null> {
  const [legacyRaw, legacyEndpoint] = await Promise.all([
    SecureStore.getItemAsync(LEGACY_AUTH_TOKEN_KEY),
    loadServerEndpoint(),
  ]);

  if (!legacyRaw || !legacyEndpoint) {
    return null;
  }
  if (
    normalizeServerEndpointKey(legacyEndpoint) !==
    normalizeServerEndpointKey(expectedEndpoint)
  ) {
    return null;
  }

  const credentials = parseStoredCredentials(legacyRaw);
  if (!credentials) {
    return null;
  }

  await SecureStore.setItemAsync(
    buildScopedTokenKey(profileId),
    serializeCredentials(credentials),
  );
  await SecureStore.deleteItemAsync(LEGACY_AUTH_TOKEN_KEY);
  return credentials;
}

/**
 * 结构化读取服务器凭证：区分「存在」「未登录」「底层安全存储读取异常」，
 * 防止 Android Keystore 瞬时异常被静默当成未登录。
 */
export function loadAuthCredentialsResult(
  profileId: string,
  expectedEndpoint?: string | null,
): Promise<LoadAuthCredentialsResult> {
  return withAuthStore(async () => {
    try {
      const scoped = await readScopedCredentialsUnlocked(profileId);
      if (scoped) {
        return { status: "found", credentials: scoped };
      }
      if (!expectedEndpoint) {
        return { status: "missing" };
      }
      const adopted = await adoptLegacyCredentialsUnlocked(profileId, expectedEndpoint);
      if (adopted) {
        return { status: "found", credentials: adopted };
      }
      return { status: "missing" };
    } catch (error) {
      return { status: "error", error };
    }
  });
}

export async function loadAuthCredentials(
  profileId: string,
  expectedEndpoint?: string | null,
): Promise<StoredAuthCredentials | null> {
  const result = await loadAuthCredentialsResult(profileId, expectedEndpoint);
  if (result.status === "error") {
    throw result.error;
  }
  return result.status === "found" ? result.credentials : null;
}

export async function loadAuthToken(
  profileId: string,
  expectedEndpoint?: string | null,
): Promise<string | null> {
  const credentials = await loadAuthCredentials(profileId, expectedEndpoint);
  return credentials?.accessToken ?? null;
}

export function saveAuthCredentials(
  creds: StoredAuthCredentials,
  profileId: string,
): Promise<void> {
  return withAuthStore(async () => {
    await SecureStore.setItemAsync(
      buildScopedTokenKey(profileId),
      serializeCredentials(creds),
    );
  });
}

export function saveAuthToken(token: string, profileId: string): Promise<void> {
  return saveAuthCredentials({ accessToken: token, refreshToken: null }, profileId);
}

/**
 * 仅当槽位中仍是 expectedAccessToken 时原子更新刷新后的凭证；
 * 若 next.refreshToken 未提供（并发宽限期命中），自动保留已保存的 refreshToken。
 */
export function updateAuthCredentialsIfCurrent(
  profileId: string,
  expectedAccessToken: string,
  next: StoredAuthCredentials,
): Promise<StoredAuthCredentials | null> {
  return withAuthStore(async () => {
    const current = await readScopedCredentialsUnlocked(profileId);
    if (!current || current.accessToken !== expectedAccessToken) {
      return null;
    }

    const merged: StoredAuthCredentials = {
      accessToken: next.accessToken,
      refreshToken:
        next.refreshToken !== undefined
          ? normalizeOptionalString(next.refreshToken)
          : (current.refreshToken ?? null),
      accessExpiresAt:
        next.accessExpiresAt !== undefined
          ? normalizeOptionalString(next.accessExpiresAt)
          : (current.accessExpiresAt ?? null),
      refreshExpiresAt:
        next.refreshExpiresAt !== undefined
          ? normalizeOptionalString(next.refreshExpiresAt)
          : (current.refreshExpiresAt ?? null),
      sessionId:
        next.sessionId !== undefined
          ? normalizeOptionalString(next.sessionId)
          : (current.sessionId ?? null),
    };

    await SecureStore.setItemAsync(
      buildScopedTokenKey(profileId),
      serializeCredentials(merged),
    );
    return merged;
  });
}

/** 清空指定服务器的凭证；传 null 时只清理旧版无作用域的残留（普通注销/删除语义，不做按值判断）。 */
export function clearAuthToken(profileId: string | null): Promise<void> {
  return withAuthStore(async () => {
    if (profileId) {
      await SecureStore.deleteItemAsync(buildScopedTokenKey(profileId));
      return;
    }
    await SecureStore.deleteItemAsync(LEGACY_AUTH_TOKEN_KEY);
  });
}

/**
 * 仅当槽位里仍是失败那份凭证时才删除，返回是否真的删了。
 * 比较与删除在同一个存储队列任务内完成，因此“旧 401”不会删掉期间刷新或重新登录保存的新凭证。
 */
export function clearAuthCredentialsIfCurrent(
  profileId: string,
  expectedAccessToken: string,
  expectedRefreshToken?: string | null,
): Promise<boolean> {
  return withAuthStore(async () => {
    const current = await readScopedCredentialsUnlocked(profileId);
    if (!current || current.accessToken !== expectedAccessToken) {
      return false;
    }
    if (
      expectedRefreshToken !== undefined &&
      expectedRefreshToken !== null &&
      (current.refreshToken ?? null) !== expectedRefreshToken
    ) {
      return false;
    }
    await SecureStore.deleteItemAsync(buildScopedTokenKey(profileId));
    return true;
  });
}

export function clearAuthTokenIfCurrent(
  profileId: string,
  expectedToken: string,
): Promise<boolean> {
  return clearAuthCredentialsIfCurrent(profileId, expectedToken);
}
