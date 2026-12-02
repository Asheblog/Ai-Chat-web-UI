import { beforeEach, describe, expect, it, vi } from "vitest";

// 旧版单服务器客户端把 token 存在这个固定 key 下，迁移必须读取它。
const LEGACY_TOKEN_KEY = "aichat.authToken";

const secureStore = vi.hoisted(() => {
  const map = new Map<string, string>();
  const hooks: {
    beforeGet: ((key: string) => Promise<void>) | null;
    beforeSet: ((key: string, value: string) => Promise<void>) | null;
    beforeDelete: ((key: string) => Promise<void>) | null;
  } = {
    beforeGet: null,
    beforeSet: null,
    beforeDelete: null,
  };
  return {
    map,
    hooks,
    getItemAsync: vi.fn(async (key: string) => {
      if (hooks.beforeGet) {
        await hooks.beforeGet(key);
      }
      return map.get(key) ?? null;
    }),
    setItemAsync: vi.fn(async (key: string, value: string) => {
      if (hooks.beforeSet) {
        await hooks.beforeSet(key, value);
      }
      map.set(key, value);
    }),
    deleteItemAsync: vi.fn(async (key: string) => {
      if (hooks.beforeDelete) {
        await hooks.beforeDelete(key);
      }
      map.delete(key);
    }),
  };
});

vi.mock("expo-secure-store", () => ({
  getItemAsync: secureStore.getItemAsync,
  setItemAsync: secureStore.setItemAsync,
  deleteItemAsync: secureStore.deleteItemAsync,
}));

import { saveServerEndpoint } from "../server-endpoint-storage";
import {
  clearAuthCredentialsIfCurrent,
  clearAuthToken,
  clearAuthTokenIfCurrent,
  loadAuthCredentials,
  loadAuthCredentialsResult,
  loadAuthToken,
  saveAuthCredentials,
  saveAuthToken,
  updateAuthCredentialsIfCurrent,
} from "./auth-token-storage";

function createDeferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

beforeEach(() => {
  secureStore.map.clear();
  secureStore.hooks.beforeGet = null;
  secureStore.hooks.beforeSet = null;
  secureStore.hooks.beforeDelete = null;
  vi.clearAllMocks();
});

describe("按服务器隔离的登录凭证", () => {
  it("不同服务器的 token 互不覆盖、互不可见", async () => {
    await saveAuthToken("token-a", "server-a");
    await saveAuthToken("token-b", "server-b");

    expect(await loadAuthToken("server-a", "http://a.example.com")).toBe("token-a");
    expect(await loadAuthToken("server-b", "http://b.example.com")).toBe("token-b");
    expect(await loadAuthToken("server-c", "http://c.example.com")).toBeNull();
  });

  it("清除一个服务器的凭证不影响其它服务器", async () => {
    await saveAuthToken("token-a", "server-a");
    await saveAuthToken("token-b", "server-b");

    await clearAuthToken("server-a");

    expect(await loadAuthToken("server-a", "http://a.example.com")).toBeNull();
    expect(await loadAuthToken("server-b", "http://b.example.com")).toBe("token-b");
  });

  it("旧单服务器 token 只迁移给地址一致的服务器", async () => {
    await saveServerEndpoint("http://192.168.1.20:3001");
    secureStore.map.set(LEGACY_TOKEN_KEY, "legacy-token");

    const token = await loadAuthToken("server-a", "http://192.168.1.20:3001/");

    expect(token).toBe("legacy-token");
    expect(secureStore.map.has(LEGACY_TOKEN_KEY)).toBe(false);
    expect(await loadAuthToken("server-a", "http://192.168.1.20:3001")).toBe("legacy-token");
  });

  it("旧 token 不得迁移到地址不同的新服务器", async () => {
    await saveServerEndpoint("http://192.168.1.20:3001");
    secureStore.map.set(LEGACY_TOKEN_KEY, "legacy-token");

    const token = await loadAuthToken("server-b", "https://chat.example.com");

    expect(token).toBeNull();
    expect(secureStore.map.get(LEGACY_TOKEN_KEY)).toBe("legacy-token");
  });

  it("未提供目标地址时不猜测归属，保持旧 token 原样", async () => {
    await saveServerEndpoint("http://192.168.1.20:3001");
    secureStore.map.set(LEGACY_TOKEN_KEY, "legacy-token");

    expect(await loadAuthToken("server-a")).toBeNull();
    expect(secureStore.map.get(LEGACY_TOKEN_KEY)).toBe("legacy-token");
  });
});

describe("v2 双 token 持久化、旧格式兼容与结构化错误区分", () => {
  it("以 v2 JSON 格式存取双 token 与过期元数据", async () => {
    await saveAuthCredentials(
      {
        accessToken: "access-1",
        refreshToken: "refresh-1",
        accessExpiresAt: "2026-12-03T00:00:00.000Z",
        refreshExpiresAt: "2027-03-01T00:00:00.000Z",
        sessionId: "sess-uuid-1",
      },
      "server-a",
    );

    const raw = secureStore.map.get("aichat.authToken.server-a");
    expect(raw).toBeDefined();
    expect(JSON.parse(raw!)).toEqual({
      v: 2,
      accessToken: "access-1",
      refreshToken: "refresh-1",
      accessExpiresAt: "2026-12-03T00:00:00.000Z",
      refreshExpiresAt: "2027-03-01T00:00:00.000Z",
      sessionId: "sess-uuid-1",
    });

    await expect(loadAuthCredentialsResult("server-a")).resolves.toEqual({
      status: "found",
      credentials: {
        accessToken: "access-1",
        refreshToken: "refresh-1",
        accessExpiresAt: "2026-12-03T00:00:00.000Z",
        refreshExpiresAt: "2027-03-01T00:00:00.000Z",
        sessionId: "sess-uuid-1",
      },
    });
  });

  it("透明兼容旧版槽位中直接存放的原始 JWT 字符串", async () => {
    secureStore.map.set("aichat.authToken.server-a", "eyJhbGciOiJIUzI1NiJ9.legacy.sig");

    await expect(loadAuthCredentialsResult("server-a")).resolves.toEqual({
      status: "found",
      credentials: {
        accessToken: "eyJhbGciOiJIUzI1NiJ9.legacy.sig",
        refreshToken: null,
        accessExpiresAt: null,
        refreshExpiresAt: null,
        sessionId: null,
      },
    });
    await expect(loadAuthToken("server-a")).resolves.toBe("eyJhbGciOiJIUzI1NiJ9.legacy.sig");
  });

  it("loadAuthCredentialsResult 区分 Keystore 读取异常与未登录（missing）", async () => {
    await expect(loadAuthCredentialsResult("server-a")).resolves.toEqual({
      status: "missing",
    });

    const keystoreError = new Error("DecryptException: Keystore unavailable");
    secureStore.getItemAsync.mockRejectedValueOnce(keystoreError);

    await expect(loadAuthCredentialsResult("server-a")).resolves.toEqual({
      status: "error",
      error: keystoreError,
    });
  });

  it("所有读取均串行排队，不会越过正在进行的保存读到旧值", async () => {
    await saveAuthCredentials({ accessToken: "token-old", refreshToken: "rt-old" }, "server-a");

    const writeReached = createDeferred();
    const writeGate = createDeferred();
    secureStore.hooks.beforeSet = async (key) => {
      if (!key.includes("server-a")) return;
      writeReached.resolve();
      await writeGate.promise;
    };

    const saving = saveAuthCredentials(
      { accessToken: "token-new", refreshToken: "rt-new" },
      "server-a",
    );
    await writeReached.promise;

    // 写盘尚未结束时发起读取：必须排在写入之后，拿到新凭证而非旧凭证。
    let resolvedEarly = false;
    const reading = loadAuthCredentials("server-a").then((creds) => {
      resolvedEarly = true;
      return creds;
    });
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(resolvedEarly).toBe(false);

    writeGate.resolve();
    await saving;
    await expect(reading).resolves.toMatchObject({
      accessToken: "token-new",
      refreshToken: "rt-new",
    });
  });

  it("updateAuthCredentialsIfCurrent 在宽限期省略 refreshToken 时保留原 refreshToken，且不覆盖新登录", async () => {
    await saveAuthCredentials(
      {
        accessToken: "access-1",
        refreshToken: "refresh-1",
        accessExpiresAt: "2026-12-03T00:00:00.000Z",
        refreshExpiresAt: "2027-03-01T00:00:00.000Z",
        sessionId: "sess-1",
      },
      "server-a",
    );

    const updated = await updateAuthCredentialsIfCurrent("server-a", "access-1", {
      accessToken: "access-2",
      accessExpiresAt: "2026-12-03T02:00:00.000Z",
      // refreshToken 省略（并发宽限期命中）
    });
    expect(updated).toEqual({
      accessToken: "access-2",
      refreshToken: "refresh-1",
      accessExpiresAt: "2026-12-03T02:00:00.000Z",
      refreshExpiresAt: "2027-03-01T00:00:00.000Z",
      sessionId: "sess-1",
    });

    // 若期望 accessToken 已过时（已被刷新或重新登录），拒绝覆盖。
    await expect(
      updateAuthCredentialsIfCurrent("server-a", "access-1", {
        accessToken: "access-stale",
        refreshToken: "refresh-stale",
      }),
    ).resolves.toBeNull();

    await expect(loadAuthCredentials("server-a")).resolves.toMatchObject({
      accessToken: "access-2",
      refreshToken: "refresh-1",
    });
  });
});

describe("按值清理（旧 401 只能失效它自己那份凭证）", () => {
  it("槽位仍是失败 token 时删除", async () => {
    await saveAuthToken("token-old", "server-a");

    await expect(clearAuthTokenIfCurrent("server-a", "token-old")).resolves.toBe(true);

    expect(await loadAuthToken("server-a", "http://a.example.com")).toBeNull();
  });

  it("槽位已换成新 token 时保留新 token", async () => {
    await saveAuthToken("token-new", "server-a");

    await expect(clearAuthTokenIfCurrent("server-a", "token-old")).resolves.toBe(false);

    expect(await loadAuthToken("server-a", "http://a.example.com")).toBe("token-new");
  });

  it("clearAuthCredentialsIfCurrent 同时校验 refreshToken，不误删新凭证", async () => {
    await saveAuthCredentials(
      { accessToken: "access-1", refreshToken: "refresh-new" },
      "server-a",
    );

    await expect(
      clearAuthCredentialsIfCurrent("server-a", "access-1", "refresh-old"),
    ).resolves.toBe(false);
    await expect(
      clearAuthCredentialsIfCurrent("server-a", "access-1", "refresh-new"),
    ).resolves.toBe(true);
    await expect(loadAuthCredentials("server-a")).resolves.toBeNull();
  });

  it("并发回归：删除进行中保存的新 token 必须排队，最终不能被旧 401 删掉", async () => {
    await saveAuthToken("token-old", "server-a");
    secureStore.setItemAsync.mockClear();

    const deleteReached = createDeferred();
    const deleteGate = createDeferred();
    secureStore.hooks.beforeDelete = async (key) => {
      if (!key.includes("server-a")) return;
      deleteReached.resolve();
      await deleteGate.promise;
    };

    // 旧 401 触发的按值清理：读到 token-old 后卡在删除前的窗口里。
    const clearing = clearAuthTokenIfCurrent("server-a", "token-old");
    await deleteReached.promise;

    // 用户在这个窗口里完成了新登录。
    const saving = saveAuthToken("token-new", "server-a");
    await new Promise((resolve) => setTimeout(resolve, 0));

    // 串行化要求：删除没结束前，新 token 不得落盘（否则会被上面的删除连带清掉）。
    expect(secureStore.setItemAsync).not.toHaveBeenCalled();

    deleteGate.resolve();
    await expect(clearing).resolves.toBe(true);
    await saving;

    expect(await loadAuthToken("server-a", "http://a.example.com")).toBe("token-new");
  });
});
