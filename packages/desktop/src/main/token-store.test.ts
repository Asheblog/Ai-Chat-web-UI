import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createTokenStore, type TokenCryptoAdapter } from "./token-store";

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

  it("falls back to explicit plain record marker only when OS encryption is unavailable", async () => {
    const dir = await makeTempDir();
    const filePath = join(dir, "auth-tokens.json");
    const store = createTokenStore({
      filePath,
      crypto: {
        isEncryptionAvailable: () => false,
        encryptString: () => {
          throw new Error("should not call");
        },
        decryptString: () => {
          throw new Error("should not call");
        },
      },
    });

    await store.setToken("server-a", "plain-fallback-token");
    const diskJson = JSON.parse(await readFile(filePath, "utf8")) as {
      tokens: Record<string, { mode: string; value: string }>;
    };
    expect(diskJson.tokens["server-a"]).toEqual({
      mode: "plain",
      value: "plain-fallback-token",
    });
    expect(await store.getToken("server-a")).toBe("plain-fallback-token");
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

  it("serializes concurrent writes without clobbering sibling server tokens", async () => {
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
