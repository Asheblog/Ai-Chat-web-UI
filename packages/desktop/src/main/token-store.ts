import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname } from "node:path";

export interface TokenCryptoAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plainText: string): Buffer;
  decryptString(encrypted: Buffer): string;
}

export type StoredTokenRecord =
  | { mode: "safeStorage"; value: string }
  | { mode: "plain"; value: string };

type AuthTokensPayload = {
  version: 1;
  tokens: Record<string, StoredTokenRecord>;
};

export interface TokenStore {
  getToken(profileId: string): Promise<string | null>;
  hasToken(profileId: string): Promise<boolean>;
  setToken(profileId: string, token: string): Promise<void>;
  clearToken(profileId: string): Promise<void>;
  clearTokenIfCurrent(profileId: string, expectedToken: string): Promise<boolean>;
}

export type TokenStoreOptions = {
  filePath: string;
  crypto?: TokenCryptoAdapter;
};

const FALLBACK_PLAIN_CRYPTO: TokenCryptoAdapter = {
  isEncryptionAvailable: () => false,
  encryptString: (plainText) => Buffer.from(plainText, "utf8"),
  decryptString: (encrypted) => encrypted.toString("utf8"),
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
  return (
    (record.mode === "safeStorage" || record.mode === "plain") &&
    typeof record.value === "string" &&
    record.value.length > 0
  );
}

async function readTokensFile(filePath: string): Promise<AuthTokensPayload> {
  try {
    const raw = await readFile(filePath, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { version: 1, tokens: {} };
    }
    const obj = parsed as { tokens?: unknown };
    const tokens: Record<string, StoredTokenRecord> = {};
    if (obj.tokens && typeof obj.tokens === "object" && !Array.isArray(obj.tokens)) {
      for (const [profileId, record] of Object.entries(obj.tokens)) {
        if (profileId && isValidRecord(record)) {
          tokens[profileId] = record;
        }
      }
    }
    return { version: 1, tokens };
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      // Fall back to empty map on corrupted token store without crashing startup.
    }
    return { version: 1, tokens: {} };
  }
}

function decryptRecord(record: StoredTokenRecord, crypto: TokenCryptoAdapter): string | null {
  if (record.mode === "plain") {
    return record.value || null;
  }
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
  if (crypto.isEncryptionAvailable()) {
    const encrypted = crypto.encryptString(token);
    return {
      mode: "safeStorage",
      value: Buffer.from(encrypted).toString("base64"),
    };
  }
  return {
    mode: "plain",
    value: token,
  };
}

export function createTokenStore(options: TokenStoreOptions): TokenStore {
  const crypto = options.crypto ?? FALLBACK_PLAIN_CRYPTO;
  let queue: Promise<unknown> = Promise.resolve();

  const enqueue = <T>(task: () => Promise<T>): Promise<T> => {
    const next = queue.then(task, task);
    queue = next.catch(() => {});
    return next;
  };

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

    setToken(profileId, token) {
      return enqueue(async () => {
        const id = typeof profileId === "string" ? profileId.trim() : "";
        if (!id) {
          throw new Error("Invalid profileId for token storage");
        }
        const store = await readTokensFile(options.filePath);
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
