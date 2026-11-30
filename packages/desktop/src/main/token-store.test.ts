import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
  });
});
