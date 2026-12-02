import { mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  classifyTokenStoreReadFailure,
  createTokenStore,
  TokenEncryptionUnavailableError,
  TokenStoreUnavailableError,
  type TokenCryptoAdapter,
} from "./token-store";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aichat-token-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function createUnavailableCrypto(): TokenCryptoAdapter {
  return {
    isEncryptionAvailable: () => false,
    encryptString: () => {
      throw new Error("encryption should not be attempted");
    },
    decryptString: () => {
      throw new Error("decryption should not be attempted");
    },
  };
}

function createMockSafeStorage(): TokenCryptoAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (buf) => {
      const text = buf.toString("utf8");
      if (!text.startsWith("enc:")) {
        throw new Error("corrupt ciphertext");
      }
      return text.slice(4);
    },
  };
}

describe("token-store", () => {
  it("encrypts per-server tokens with safeStorage and isolates profiles", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    const store = createTokenStore({ filePath, crypto: createMockSafeStorage() });

    await store.setToken("server-a", "secret-token-a");
    await store.setToken("server-b", "secret-token-b");

    expect(await store.hasToken("server-a")).toBe(true);
    expect(await store.getToken("server-a")).toBe("secret-token-a");
    expect(await store.getToken("server-b")).toBe("secret-token-b");

    const diskJson = JSON.parse(await readFile(filePath, "utf8")) as {
      tokens: Record<string, { mode: string; value: string }>;
    };
    expect(diskJson.tokens["server-a"]?.mode).toBe("safeStorage");
    expect(diskJson.tokens["server-a"]?.value).not.toContain("secret-token-a");

    await store.clearToken("server-a");
    expect(await store.hasToken("server-a")).toBe(false);
    expect(await store.getToken("server-a")).toBeNull();
    expect(await store.getToken("server-b")).toBe("secret-token-b");
  });

  it("refuses to persist credentials when OS encryption is unavailable", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    const store = createTokenStore({ filePath, crypto: createUnavailableCrypto() });

    await expect(store.setToken("server-a", "must-not-hit-disk")).rejects.toBeInstanceOf(
      TokenEncryptionUnavailableError,
    );
    expect(await store.hasToken("server-a")).toBe(false);
    expect(await store.getToken("server-a")).toBeNull();
    // Nothing is written, so no plaintext can ever exist on disk.
    await expect(readFile(filePath, "utf8")).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("ignores and purges legacy plaintext records at startup", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        tokens: {
          legacy: { mode: "plain", value: "legacy-secret" },
          "server-a": {
            mode: "safeStorage",
            value: Buffer.from("enc:token-a", "utf8").toString("base64"),
          },
        },
      }),
      "utf8",
    );

    const store = createTokenStore({ filePath, crypto: createMockSafeStorage() });
    expect(await store.getToken("legacy")).toBeNull();
    expect(await store.hasToken("legacy")).toBe(false);
    expect(await store.getToken("server-a")).toBe("token-a");

    // Startup migration rewrites the file without the plaintext record.
    const diskJson = JSON.parse(await readFile(filePath, "utf8")) as {
      tokens: Record<string, { mode: string; value: string }>;
    };
    expect(diskJson.tokens.legacy).toBeUndefined();
    expect(diskJson.tokens["server-a"]?.mode).toBe("safeStorage");
    expect(JSON.stringify(diskJson)).not.toContain("legacy-secret");
  });

  it("lists stored profile ids so credentials can be pruned with removed profiles", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    const store = createTokenStore({ filePath, crypto: createMockSafeStorage() });

    await store.setToken("server-b", "token-b");
    await store.setToken("server-a", "token-a");
    expect(await store.listProfileIds()).toEqual(["server-a", "server-b"]);

    await store.clearToken("server-a");
    expect(await store.listProfileIds()).toEqual(["server-b"]);
  });

  it("performs atomic compare-and-delete via clearTokenIfCurrent against TOCTOU races", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    const store = createTokenStore({ filePath, crypto: createMockSafeStorage() });

    await store.setToken("server-a", "old-token");
    // Simulate re-login replacing token before stale 401 handler executes
    await store.setToken("server-a", "new-token");

    expect(await store.clearTokenIfCurrent("server-a", "old-token")).toBe(false);
    expect(await store.getToken("server-a")).toBe("new-token");

    expect(await store.clearTokenIfCurrent("server-a", "new-token")).toBe(true);
    expect(await store.getToken("server-a")).toBeNull();
  });

  // 12 sequential read→write→rename rounds cost ~2s under a full suite; the gate runs
  // several suites at once, so give this I/O-bound check headroom instead of a flaky 5s.
  it("serializes concurrent writes without clobbering sibling server tokens", { timeout: 20_000 }, async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    const store = createTokenStore({ filePath, crypto: createMockSafeStorage() });

    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        store.setToken(`server-${index}`, `token-${index}`),
      ),
    );

    for (let index = 0; index < 12; index += 1) {
      expect(await store.getToken(`server-${index}`)).toBe(`token-${index}`);
    }
  });

  it("classifies read failures so only missing or corrupt stores can be rewritten", () => {
    expect(classifyTokenStoreReadFailure(Object.assign(new Error("gone"), { code: "ENOENT" }))).toBe(
      "missing",
    );
    expect(classifyTokenStoreReadFailure(new SyntaxError("Unexpected token"))).toBe("corrupt");
    for (const code of ["EACCES", "EPERM", "EBUSY", "EISDIR", "EIO", "EMFILE"]) {
      expect(classifyTokenStoreReadFailure(Object.assign(new Error(code), { code }))).toBe(
        "unreadable",
      );
    }
    expect(classifyTokenStoreReadFailure(new Error("unknown"))).toBe("unreadable");
  });

  it("refuses to overwrite sibling credentials when the token store cannot be read", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    // A directory at the store path makes every read fail with EISDIR/EPERM.
    await mkdir(filePath);
    const store = createTokenStore({ filePath, crypto: createMockSafeStorage() });

    await expect(store.setToken("server-a", "token-a")).rejects.toBeInstanceOf(
      TokenStoreUnavailableError,
    );
    await expect(store.getToken("server-a")).resolves.toBeNull();
    await expect(store.listProfileIds()).resolves.toEqual([]);
    await expect(store.clearToken("server-a")).resolves.toBeUndefined();
    await expect(store.clearTokenIfCurrent("server-a", "token-a")).resolves.toBe(false);

    // Nothing replaced the unreadable store.
    expect((await stat(filePath)).isDirectory()).toBe(true);
  });

  it("recovers from a corrupt token file by rewriting it on the next login", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    await writeFile(filePath, "{broken-json", "utf8");

    const store = createTokenStore({ filePath, crypto: createMockSafeStorage() });
    expect(await store.getToken("server-a")).toBeNull();

    await store.setToken("server-a", "recovered-token");
    expect(await store.getToken("server-a")).toBe("recovered-token");

    const diskJson = JSON.parse(await readFile(filePath, "utf8")) as {
      tokens: Record<string, { mode: string; value: string }>;
    };
    expect(diskJson.tokens["server-a"]?.mode).toBe("safeStorage");
  });

  it("handles corrupt token file or decryption failure gracefully", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    await writeFile(filePath, "{broken-json", "utf8");

    const store = createTokenStore({ filePath, crypto: createMockSafeStorage() });
    expect(await store.getToken("server-a")).toBeNull();

    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        tokens: {
          "server-a": { mode: "safeStorage", value: Buffer.from("bad-data").toString("base64") },
        },
      }),
      "utf8",
    );
    expect(await store.getToken("server-a")).toBeNull();
    expect(await store.getCredentialStatus("server-a")).toEqual({ status: "decrypt_failed" });
  });

  it("saves and reads v2 dual-token credentials and preserves v1 legacy string compatibility", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");

    // Seed a v1 raw JWT string encrypted via safeStorage
    await writeFile(
      filePath,
      JSON.stringify({
        version: 1,
        tokens: {
          "legacy-srv": {
            mode: "safeStorage",
            value: Buffer.from("enc:eyJhbGciOiJIUzI1NiJ9.legacy.sig", "utf8").toString("base64"),
          },
        },
      }),
      "utf8",
    );

    const store = createTokenStore({ filePath, crypto: createMockSafeStorage() });
    expect(await store.getCredentials("legacy-srv")).toEqual({
      accessToken: "eyJhbGciOiJIUzI1NiJ9.legacy.sig",
      refreshToken: null,
      accessExpiresAt: null,
      refreshExpiresAt: null,
      sessionId: null,
    });
    expect(await store.getCredentialStatus("legacy-srv")).toEqual({
      status: "present",
      hasRefreshToken: false,
    });

    await store.setCredentials("v2-srv", {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      accessExpiresAt: "2026-12-03T00:00:00.000Z",
      refreshExpiresAt: "2027-01-01T00:00:00.000Z",
      sessionId: "sess-1",
    });

    expect(await store.getToken("v2-srv")).toBe("access-1");
    expect(await store.getCredentials("v2-srv")).toEqual({
      accessToken: "access-1",
      refreshToken: "refresh-1",
      accessExpiresAt: "2026-12-03T00:00:00.000Z",
      refreshExpiresAt: "2027-01-01T00:00:00.000Z",
      sessionId: "sess-1",
    });
    expect(await store.getCredentialStatus("v2-srv")).toEqual({
      status: "present",
      hasRefreshToken: true,
    });
    expect(await store.getCredentialStatus("unknown-srv")).toEqual({ status: "missing" });

    // Confirm secrets never appear in plaintext on disk
    const rawDisk = await readFile(filePath, "utf8");
    expect(rawDisk).not.toContain("access-1");
    expect(rawDisk).not.toContain("refresh-1");
  });

  it("distinguishes unreadable and encryption_unavailable statuses in getCredentialStatus", async () => {
    const dir = await makeTempDir();
    const unreadablePath = join(dir, "unreadable.json");
    await mkdir(unreadablePath);
    const unreadableStore = createTokenStore({
      filePath: unreadablePath,
      crypto: createMockSafeStorage(),
      retryDelaysMs: [0, 0, 0],
    });
    expect(await unreadableStore.getCredentialStatus("server-a")).toEqual({
      status: "unreadable",
    });

    const encPath = join(dir, "encrypted.json");
    const writer = createTokenStore({ filePath: encPath, crypto: createMockSafeStorage() });
    await writer.setCredentials("server-a", {
      accessToken: "access-1",
      refreshToken: "refresh-1",
    });

    const unavailableReader = createTokenStore({
      filePath: encPath,
      crypto: createUnavailableCrypto(),
    });
    expect(await unavailableReader.getCredentialStatus("server-a")).toEqual({
      status: "encryption_unavailable",
    });
    expect(await unavailableReader.getCredentialStatus("never-logged-in")).toEqual({
      status: "missing",
    });
  });

  it("updates credentials atomically via updateCredentialsIfCurrent and preserves refreshToken when omitted", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    const store = createTokenStore({ filePath, crypto: createMockSafeStorage() });

    await store.setCredentials("server-a", {
      accessToken: "access-1",
      refreshToken: "refresh-1",
      accessExpiresAt: "2026-12-03T00:00:00.000Z",
      refreshExpiresAt: "2027-01-01T00:00:00.000Z",
      sessionId: "sess-1",
    });

    // Grace-window hit: refreshToken omitted -> existing refreshToken preserved
    expect(
      await store.updateCredentialsIfCurrent("server-a", "access-1", {
        accessToken: "access-2",
        accessExpiresAt: "2026-12-03T01:00:00.000Z",
      }),
    ).toBe(true);
    expect(await store.getCredentials("server-a")).toEqual({
      accessToken: "access-2",
      refreshToken: "refresh-1",
      accessExpiresAt: "2026-12-03T01:00:00.000Z",
      refreshExpiresAt: "2027-01-01T00:00:00.000Z",
      sessionId: "sess-1",
    });

    // Stale expectedAccessToken must not overwrite newer credentials
    expect(
      await store.updateCredentialsIfCurrent("server-a", "access-1", {
        accessToken: "stale-overwrite",
        refreshToken: "stale-refresh",
      }),
    ).toBe(false);
    expect((await store.getCredentials("server-a"))?.accessToken).toBe("access-2");

    // Atomic clear checks both accessToken and refreshToken when provided
    expect(await store.clearCredentialsIfCurrent("server-a", "access-2", "wrong-refresh")).toBe(
      false,
    );
    expect(await store.clearCredentialsIfCurrent("server-a", "access-2", "refresh-1")).toBe(true);
    expect(await store.getCredentials("server-a")).toBeNull();
  });

  it("retries transient Windows EBUSY lock errors on readFile and atomic rename", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");

    let renameFailures = 2;
    const renameSpy = vi.fn(async (oldPath: Parameters<typeof rename>[0], newPath: Parameters<typeof rename>[1]) => {
      if (renameFailures > 0) {
        renameFailures -= 1;
        throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      }
      return rename(oldPath, newPath);
    });

    let readFailures = 2;
    const readFileSpy = vi.fn(async (target: string, encoding: BufferEncoding) => {
      if (readFailures > 0) {
        readFailures -= 1;
        throw Object.assign(new Error("resource busy"), { code: "EBUSY" });
      }
      return readFile(target, encoding);
    });

    const store = createTokenStore({
      filePath,
      crypto: createMockSafeStorage(),
      fsOps: {
        rename: renameSpy as typeof rename,
        readFile: readFileSpy,
      },
      retryDelaysMs: [0, 0, 0],
    });

    await store.setCredentials("server-a", {
      accessToken: "retry-access",
      refreshToken: "retry-refresh",
    });
    expect(renameSpy).toHaveBeenCalledTimes(3);

    readFailures = 2;
    expect(await store.getCredentials("server-a")).toMatchObject({
      accessToken: "retry-access",
      refreshToken: "retry-refresh",
    });
    expect(readFileSpy).toHaveBeenCalled();
  });
});
