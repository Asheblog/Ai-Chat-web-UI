import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type {
  AuthCredentialStatus,
  AuthCredentialStatusResult,
} from "../shared/ipc-contract";
import { DEFAULT_FS_RETRY_DELAYS_MS, withTransientFsRetry } from "./fs-retry";

export interface TokenCryptoAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export interface StoredAuthCredentials {
  accessToken: string;
  refreshToken?: string | null;
  accessExpiresAt?: string | null;
  refreshExpiresAt?: string | null;
  sessionId?: string | null;
}

export type CredentialStatus = AuthCredentialStatus;
export type CredentialStatusResult = AuthCredentialStatusResult;

/**
 * 只允许加密记录。旧版的 `mode: "plain"` 记录在读取时被忽略，
 * 并在下一次写入时从磁盘清除，不再作为长期凭据使用（ADR 0053）。
 */
export type StoredTokenRecord = {
  mode: "safeStorage";
  value: string;
};

/** 系统未提供安全凭据存储时拒绝持久化，而不是退化为明文。 */
export class TokenEncryptionUnavailableError extends Error {
  constructor() {
    super("OS credential encryption is unavailable");
    this.name = "TokenEncryptionUnavailableError";
  }
}

/** 凭据库无法读取时拒绝写入，避免用空快照覆盖其他档案的令牌。 */
export class TokenStoreUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Token store is unreadable; refusing to overwrite sibling credentials");
    this.name = "TokenStoreUnavailableError";
    this.cause = cause;
  }
}

export type TokensReadFailure = "missing" | "corrupt" | "unreadable";

/**
 * 读取失败分类：只有「文件不存在」与「内容损坏」可以按空库继续；
 * 其余 I/O 错误（权限、占用、路径异常等）都视为不可读，写入必须放弃。
 */
export function classifyTokenStoreReadFailure(error: unknown): TokensReadFailure {
  if (error instanceof SyntaxError) {
    return "corrupt";
  }
  const code = (error as { code?: unknown } | null | undefined)?.code;
  if (code === "ENOENT") {
    return "missing";
  }
  return "unreadable";
}

type AuthTokensPayload = {
  version: 1;
  tokens: Record<string, StoredTokenRecord>;
};

type TokensFileRead = AuthTokensPayload & {
  /** 文件里存在被忽略的旧记录（例如明文），需要重写以清除。 */
  legacyRecordsDropped: boolean;
  failure: TokensReadFailure | null;
};

export type TokenStoreFsOps = {
  mkdir: typeof mkdir;
  readFile: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  rename: typeof rename;
  unlink: typeof unlink;
  writeFile: typeof writeFile;
};

const DEFAULT_FS_OPS: TokenStoreFsOps = {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
};

export interface TokenStore {
  getToken(profileId: string): Promise<string | null>;
  getCredentials(profileId: string): Promise<StoredAuthCredentials | null>;
  getCredentialStatus(profileId: string): Promise<CredentialStatusResult>;
  hasToken(profileId: string): Promise<boolean>;
  /** 凭据清理使用：返回当前持有令牌的档案 id（排序后，便于确定性比较）。 */
  listProfileIds(): Promise<string[]>;
  setToken(profileId: string, token: string): Promise<void>;
  setCredentials(profileId: string, creds: StoredAuthCredentials): Promise<void>;
  updateCredentialsIfCurrent(
    profileId: string,
    expectedAccessToken: string,
    next: Partial<StoredAuthCredentials> & { accessToken: string },
  ): Promise<boolean>;
  clearToken(profileId: string): Promise<void>;
  clearTokenIfCurrent(profileId: string, expectedToken: string): Promise<boolean>;
  clearCredentialsIfCurrent(
    profileId: string,
    expectedAccessToken: string,
    expectedRefreshToken?: string | null,
  ): Promise<boolean>;
}

export type TokenStoreOptions = {
  filePath: string;
  /** 必传：生产使用 Electron safeStorage，测试使用可控的 fake crypto。 */
  crypto: TokenCryptoAdapter;
  fsOps?: Partial<TokenStoreFsOps>;
  retryDelaysMs?: readonly number[];
};

function normalizeOptionalString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  return value.trim().length > 0 ? value : null;
}

function encodeCredentialsPayload(creds: StoredAuthCredentials): string {
  return JSON.stringify({
    v: 2,
    accessToken: creds.accessToken,
    refreshToken: normalizeOptionalString(creds.refreshToken),
    accessExpiresAt: normalizeOptionalString(creds.accessExpiresAt),
    refreshExpiresAt: normalizeOptionalString(creds.refreshExpiresAt),
    sessionId: normalizeOptionalString(creds.sessionId),
  });
}

function decodeCredentialsPayload(decrypted: string): StoredAuthCredentials | null {
  if (decrypted.length === 0) {
    return null;
  }
  // v2 JSON payload stored inside safeStorage; v1 raw JWT strings do not start with '{'.
  if (decrypted.startsWith("{")) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(decrypted) as unknown;
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return null;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.accessToken !== "string" || obj.accessToken.trim().length === 0) {
      return null;
    }
    return {
      accessToken: obj.accessToken,
      refreshToken: normalizeOptionalString(obj.refreshToken),
      accessExpiresAt: normalizeOptionalString(obj.accessExpiresAt),
      refreshExpiresAt: normalizeOptionalString(obj.refreshExpiresAt),
      sessionId: normalizeOptionalString(obj.sessionId),
    };
  }
  return {
    accessToken: decrypted,
    refreshToken: null,
    accessExpiresAt: null,
    refreshExpiresAt: null,
    sessionId: null,
  };
}

async function writeTokensFileAtomic(
  filePath: string,
  payload: AuthTokensPayload,
  fsOps: TokenStoreFsOps,
  retryDelaysMs: readonly number[],
): Promise<void> {
  await fsOps.mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await fsOps.writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await withTransientFsRetry(() => fsOps.rename(tempPath, filePath), retryDelaysMs);
  } catch (error) {
    await fsOps.unlink(tempPath).catch(() => {});
    throw error;
  }
}

function isValidRecord(value: unknown): value is StoredTokenRecord {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as { mode?: unknown; value?: unknown };
  return record.mode === "safeStorage" && typeof record.value === "string" && record.value.length > 0;
}

function emptyRead(failure: TokensReadFailure | null): TokensFileRead {
  return { version: 1, tokens: {}, legacyRecordsDropped: false, failure };
}

async function readTokensFile(
  filePath: string,
  fsOps: TokenStoreFsOps,
  retryDelaysMs: readonly number[],
): Promise<TokensFileRead> {
  let raw: string;
  try {
    raw = await withTransientFsRetry(
      () => fsOps.readFile(filePath, "utf8") as Promise<string>,
      retryDelaysMs,
    );
  } catch (error) {
    const failure = classifyTokenStoreReadFailure(error);
    return emptyRead(failure === "missing" ? null : failure);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch (error) {
    return emptyRead(classifyTokenStoreReadFailure(error));
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return emptyRead("corrupt");
  }

  const obj = parsed as { tokens?: unknown };
  const tokens: Record<string, StoredTokenRecord> = {};
  let legacyRecordsDropped = false;
  if (obj.tokens && typeof obj.tokens === "object" && !Array.isArray(obj.tokens)) {
    for (const [profileId, record] of Object.entries(obj.tokens)) {
      if (!profileId) {
        legacyRecordsDropped = true;
        continue;
      }
      if (isValidRecord(record)) {
        tokens[profileId] = record;
      } else {
        // 旧明文或未知记录不进入内存，并在下一次写盘时从文件中清除。
        legacyRecordsDropped = true;
      }
    }
  }
  return { version: 1, tokens, legacyRecordsDropped, failure: null };
}

type DecryptOutcome =
  | { status: "present"; credentials: StoredAuthCredentials }
  | { status: "decrypt_failed" }
  | { status: "encryption_unavailable" };

function decryptRecordWithStatus(
  record: StoredTokenRecord,
  crypto: TokenCryptoAdapter,
): DecryptOutcome {
  if (!crypto.isEncryptionAvailable()) {
    return { status: "encryption_unavailable" };
  }
  try {
    const decrypted = crypto.decryptString(Buffer.from(record.value, "base64"));
    const credentials = decodeCredentialsPayload(decrypted);
    if (!credentials) {
      return { status: "decrypt_failed" };
    }
    return { status: "present", credentials };
  } catch {
    return { status: "decrypt_failed" };
  }
}

function decryptRecordCredentials(
  record: StoredTokenRecord,
  crypto: TokenCryptoAdapter,
): StoredAuthCredentials | null {
  const outcome = decryptRecordWithStatus(record, crypto);
  return outcome.status === "present" ? outcome.credentials : null;
}

function encryptCredentials(
  creds: StoredAuthCredentials,
  crypto: TokenCryptoAdapter,
): StoredTokenRecord {
  if (!crypto.isEncryptionAvailable()) {
    throw new TokenEncryptionUnavailableError();
  }
  return {
    mode: "safeStorage",
    value: Buffer.from(crypto.encryptString(encodeCredentialsPayload(creds))).toString("base64"),
  };
}

export function createTokenStore(options: TokenStoreOptions): TokenStore {
  const crypto = options.crypto;
  const fsOps: TokenStoreFsOps = {
    ...DEFAULT_FS_OPS,
    ...options.fsOps,
  };
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_FS_RETRY_DELAYS_MS;
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  // 一次性清除旧版明文凭据：先于任何调用排队，失败时保留原文件（记录仍被忽略）。
  void enqueue(async () => {
    const file = await readTokensFile(options.filePath, fsOps, retryDelaysMs);
    if (file.failure !== null || !file.legacyRecordsDropped) return;
    await writeTokensFileAtomic(
      options.filePath,
      { version: 1, tokens: file.tokens },
      fsOps,
      retryDelaysMs,
    );
  }).catch(() => {});

  const getCredentialsUnlocked = async (
    profileId: string,
  ): Promise<StoredAuthCredentials | null> => {
    const id = typeof profileId === "string" ? profileId.trim() : "";
    if (!id) return null;
    const store = await readTokensFile(options.filePath, fsOps, retryDelaysMs);
    const record = store.tokens[id];
    if (!record) return null;
    return decryptRecordCredentials(record, crypto);
  };

  const setCredentialsUnlocked = async (
    profileId: string,
    creds: StoredAuthCredentials,
  ): Promise<void> => {
    const id = typeof profileId === "string" ? profileId.trim() : "";
    if (!id) {
      throw new Error("Invalid profileId for token storage");
    }
    const store = await readTokensFile(options.filePath, fsOps, retryDelaysMs);
    // 读失败时不能写：空快照会覆盖其他档案仍然有效的令牌。
    if (store.failure === "unreadable") {
      throw new TokenStoreUnavailableError();
    }
    if (!creds || typeof creds.accessToken !== "string" || creds.accessToken.trim().length === 0) {
      if (Object.prototype.hasOwnProperty.call(store.tokens, id)) {
        delete store.tokens[id];
        await writeTokensFileAtomic(
          options.filePath,
          { version: 1, tokens: store.tokens },
          fsOps,
          retryDelaysMs,
        );
      }
      return;
    }
    store.tokens[id] = encryptCredentials(creds, crypto);
    await writeTokensFileAtomic(
      options.filePath,
      { version: 1, tokens: store.tokens },
      fsOps,
      retryDelaysMs,
    );
  };

  const clearCredentialsIfCurrentUnlocked = async (
    profileId: string,
    expectedAccessToken: string,
    expectedRefreshToken?: string | null,
  ): Promise<boolean> => {
    const id = typeof profileId === "string" ? profileId.trim() : "";
    if (!id || typeof expectedAccessToken !== "string" || expectedAccessToken.length === 0) {
      return false;
    }
    const store = await readTokensFile(options.filePath, fsOps, retryDelaysMs);
    if (store.failure === "unreadable") {
      return false;
    }
    const record = store.tokens[id];
    if (!record) {
      return false;
    }
    const current = decryptRecordCredentials(record, crypto);
    if (!current || current.accessToken !== expectedAccessToken) {
      return false;
    }
    if (expectedRefreshToken !== undefined) {
      const normalizedExpected = normalizeOptionalString(expectedRefreshToken);
      const normalizedCurrent = normalizeOptionalString(current.refreshToken);
      if (normalizedCurrent !== normalizedExpected) {
        return false;
      }
    }
    delete store.tokens[id];
    await writeTokensFileAtomic(
      options.filePath,
      { version: 1, tokens: store.tokens },
      fsOps,
      retryDelaysMs,
    );
    return true;
  };

  return {
    getToken(profileId) {
      return enqueue(async () => (await getCredentialsUnlocked(profileId))?.accessToken ?? null);
    },

    getCredentials(profileId) {
      return enqueue(() => getCredentialsUnlocked(profileId));
    },

    getCredentialStatus(profileId) {
      return enqueue(async (): Promise<CredentialStatusResult> => {
        const id = typeof profileId === "string" ? profileId.trim() : "";
        if (!id) return { status: "missing" };
        const store = await readTokensFile(options.filePath, fsOps, retryDelaysMs);
        if (store.failure === "unreadable") {
          return { status: "unreadable" };
        }
        const record = store.tokens[id];
        if (!record) {
          return { status: "missing" };
        }
        const outcome = decryptRecordWithStatus(record, crypto);
        if (outcome.status === "present") {
          return {
            status: "present",
            hasRefreshToken: Boolean(outcome.credentials.refreshToken),
          };
        }
        return { status: outcome.status };
      });
    },

    hasToken(profileId) {
      return enqueue(async () => (await getCredentialsUnlocked(profileId)) !== null);
    },

    listProfileIds() {
      return enqueue(async () => {
        const store = await readTokensFile(options.filePath, fsOps, retryDelaysMs);
        return Object.keys(store.tokens).sort();
      });
    },

    setToken(profileId, token) {
      return enqueue(() =>
        setCredentialsUnlocked(profileId, {
          accessToken: token,
          refreshToken: null,
          accessExpiresAt: null,
          refreshExpiresAt: null,
          sessionId: null,
        }),
      );
    },

    setCredentials(profileId, creds) {
      return enqueue(() => setCredentialsUnlocked(profileId, creds));
    },

    updateCredentialsIfCurrent(profileId, expectedAccessToken, next) {
      return enqueue(async () => {
        const id = typeof profileId === "string" ? profileId.trim() : "";
        if (
          !id ||
          typeof expectedAccessToken !== "string" ||
          expectedAccessToken.length === 0 ||
          !next ||
          typeof next.accessToken !== "string" ||
          next.accessToken.trim().length === 0
        ) {
          return false;
        }
        const store = await readTokensFile(options.filePath, fsOps, retryDelaysMs);
        if (store.failure === "unreadable") {
          throw new TokenStoreUnavailableError();
        }
        const record = store.tokens[id];
        if (!record) {
          return false;
        }
        const current = decryptRecordCredentials(record, crypto);
        if (!current || current.accessToken !== expectedAccessToken) {
          return false;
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
        store.tokens[id] = encryptCredentials(merged, crypto);
        await writeTokensFileAtomic(
          options.filePath,
          { version: 1, tokens: store.tokens },
          fsOps,
          retryDelaysMs,
        );
        return true;
      });
    },

    clearToken(profileId) {
      return enqueue(async () => {
        const id = typeof profileId === "string" ? profileId.trim() : "";
        if (!id) return;
        const store = await readTokensFile(options.filePath, fsOps, retryDelaysMs);
        // 读失败时跳过（写入会覆盖兄弟档案的令牌），由服务端 401 或后续清理重试。
        if (store.failure === "unreadable") {
          return;
        }
        if (!Object.prototype.hasOwnProperty.call(store.tokens, id)) {
          return;
        }
        delete store.tokens[id];
        await writeTokensFileAtomic(
          options.filePath,
          { version: 1, tokens: store.tokens },
          fsOps,
          retryDelaysMs,
        );
      });
    },

    clearTokenIfCurrent(profileId, expectedToken) {
      return enqueue(() => clearCredentialsIfCurrentUnlocked(profileId, expectedToken));
    },

    clearCredentialsIfCurrent(profileId, expectedAccessToken, expectedRefreshToken) {
      return enqueue(() =>
        clearCredentialsIfCurrentUnlocked(profileId, expectedAccessToken, expectedRefreshToken),
      );
    },
  };
}
