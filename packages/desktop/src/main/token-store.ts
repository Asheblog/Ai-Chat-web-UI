import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface TokenCryptoAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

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

export interface TokenStore {
  getToken(profileId: string): Promise<string | null>;
  hasToken(profileId: string): Promise<boolean>;
  /** 凭据清理使用：返回当前持有令牌的档案 id（排序后，便于确定性比较）。 */
  listProfileIds(): Promise<string[]>;
  setToken(profileId: string, token: string): Promise<void>;
  clearToken(profileId: string): Promise<void>;
  clearTokenIfCurrent(profileId: string, expectedToken: string): Promise<boolean>;
}

export type TokenStoreOptions = {
  filePath: string;
  /** 必传：生产使用 Electron safeStorage，测试使用可控的 fake crypto。 */
  crypto: TokenCryptoAdapter;
};

async function writeTokensFileAtomic(filePath: string, payload: AuthTokensPayload): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await writeFile(tempPath, `${JSON.stringify(payload, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
    });
    await rename(tempPath, filePath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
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

async function readTokensFile(filePath: string): Promise<TokensFileRead> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf8");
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

function decryptRecord(record: StoredTokenRecord, crypto: TokenCryptoAdapter): string | null {
  if (!crypto.isEncryptionAvailable()) {
    return null;
  }
  try {
    const decrypted = crypto.decryptString(Buffer.from(record.value, "base64"));
    return decrypted.length > 0 ? decrypted : null;
  } catch {
    return null;
  }
}

function encryptToken(token: string, crypto: TokenCryptoAdapter): StoredTokenRecord {
  if (!crypto.isEncryptionAvailable()) {
    throw new TokenEncryptionUnavailableError();
  }
  return {
    mode: "safeStorage",
    value: Buffer.from(crypto.encryptString(token)).toString("base64"),
  };
}

export function createTokenStore(options: TokenStoreOptions): TokenStore {
  const crypto = options.crypto;
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

  // 一次性清除旧版明文凭据：先于任何调用排队，失败时保留原文件（记录仍被忽略）。
  void enqueue(async () => {
    const file = await readTokensFile(options.filePath);
    if (file.failure !== null || !file.legacyRecordsDropped) return;
    await writeTokensFileAtomic(options.filePath, { version: 1, tokens: file.tokens });
  }).catch(() => {});

  const getTokenUnlocked = async (profileId: string): Promise<string | null> => {
    const id = typeof profileId === "string" ? profileId.trim() : "";
    if (!id) return null;
    const store = await readTokensFile(options.filePath);
    const record = store.tokens[id];
    if (!record) return null;
    return decryptRecord(record, crypto);
  };

  return {
    getToken(profileId) {
      return enqueue(() => getTokenUnlocked(profileId));
    },

    hasToken(profileId) {
      return enqueue(async () => (await getTokenUnlocked(profileId)) !== null);
    },

    listProfileIds() {
      return enqueue(async () => {
        const store = await readTokensFile(options.filePath);
        return Object.keys(store.tokens).sort();
      });
    },

    setToken(profileId, token) {
      return enqueue(async () => {
        const id = typeof profileId === "string" ? profileId.trim() : "";
        if (!id) {
          throw new Error("Invalid profileId for token storage");
        }
        const store = await readTokensFile(options.filePath);
        // 读失败时不能写：空快照会覆盖其他档案仍然有效的令牌。
        if (store.failure === "unreadable") {
          throw new TokenStoreUnavailableError();
        }
        if (typeof token !== "string" || token.trim().length === 0) {
          if (Object.prototype.hasOwnProperty.call(store.tokens, id)) {
            delete store.tokens[id];
            await writeTokensFileAtomic(options.filePath, store);
          }
          return;
        }
        store.tokens[id] = encryptToken(token, crypto);
        await writeTokensFileAtomic(options.filePath, store);
      });
    },

    clearToken(profileId) {
      return enqueue(async () => {
        const id = typeof profileId === "string" ? profileId.trim() : "";
        if (!id) return;
        const store = await readTokensFile(options.filePath);
        // 读失败时跳过（写入会覆盖兄弟档案的令牌），由服务端 401 或后续清理重试。
        if (store.failure === "unreadable") {
          return;
        }
        if (!Object.prototype.hasOwnProperty.call(store.tokens, id)) {
          return;
        }
        delete store.tokens[id];
        await writeTokensFileAtomic(options.filePath, store);
      });
    },

    clearTokenIfCurrent(profileId, expectedToken) {
      return enqueue(async () => {
        const id = typeof profileId === "string" ? profileId.trim() : "";
        if (!id || typeof expectedToken !== "string" || expectedToken.length === 0) {
          return false;
        }
        const store = await readTokensFile(options.filePath);
        if (store.failure === "unreadable") {
          return false;
        }
        const record = store.tokens[id];
        if (!record) {
          return false;
        }
        const currentToken = decryptRecord(record, crypto);
        if (currentToken !== expectedToken) {
          return false;
        }
        delete store.tokens[id];
        await writeTokensFileAtomic(options.filePath, store);
        return true;
      });
    },
  };
}
