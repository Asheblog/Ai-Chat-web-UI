import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AuthUnauthorizedEvent, ProxyStreamEvent } from "../shared/ipc-contract";
import type { ServerProfile } from "../shared/types";
import { createApiProxy } from "./api-proxy";
import { createTokenStore, type TokenCryptoAdapter } from "./token-store";

function createTestTokenCrypto(): TokenCryptoAdapter {
  return {
    isEncryptionAvailable: () => true,
    encryptString: (plain) => Buffer.from(`enc:${plain}`, "utf8"),
    decryptString: (buffer) => {
      const text = buffer.toString("utf8");
      if (!text.startsWith("enc:")) {
        throw new Error("corrupt ciphertext");
      }
      return text.slice(4);
    },
  };
}

function createTestTokenStore(filePath: string) {
  return createTokenStore({ filePath, crypto: createTestTokenCrypto() });
}

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aichat-api-proxy-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

const PROFILE_A: ServerProfile = {
  id: "profile-a",
  name: "Server A",
  endpoint: "https://a.example.test/subpath",
  lastConnectedAt: "2026-01-01T00:00:00.000Z",
};

const PROFILE_B: ServerProfile = {
  id: "profile-b",
  name: "Server B",
  endpoint: "https://b.example.test",
  lastConnectedAt: "2026-01-01T00:00:00.000Z",
};

function createSseResponse(chunks: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("api-proxy", () => {
  it("attaches profile-isolated Bearer tokens, unwraps envelopes, and supports plain JSON", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "token-aaa");
    await tokenStore.setToken("profile-b", "token-bbb");

    const seenHeaders: Array<{ url: string; auth: string | null }> = [];
    const proxy = createApiProxy({
      tokenStore,
      getProfile: (id) => (id === "profile-a" ? PROFILE_A : id === "profile-b" ? PROFILE_B : null),
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        seenHeaders.push({ url: String(input), auth: headers.get("Authorization") });
        if (String(input).endsWith("/api/envelope")) {
          return Response.json({ success: true, data: { ok: 42 } });
        }
        return Response.json({ plain: "value" });
      },
    });

    const envelopeRes = await proxy.request<{ ok: number }>({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/envelope",
      authenticated: true,
    });
    expect(envelopeRes).toEqual({ ok: true, status: 200, data: { ok: 42 } });

    const plainRes = await proxy.request<{ plain: string }>({
      profileId: "profile-b",
      endpoint: PROFILE_B.endpoint,
      path: "/api/plain",
      authenticated: false,
    });
    expect(plainRes).toEqual({ ok: true, status: 200, data: { plain: "value" } });

    expect(seenHeaders).toEqual([
      { url: "https://a.example.test/subpath/api/envelope", auth: "Bearer token-aaa" },
      { url: "https://b.example.test/api/plain", auth: null },
    ]);
  });

  it("blocks endpoint mismatches, cross-origin path escapes, and unconfirmed HTTP", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "token-aaa");
    const fetchSpy = vi.fn<typeof fetch>();

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      fetch: fetchSpy,
    });

    const mismatch = await proxy.request({
      profileId: "profile-a",
      endpoint: "https://evil.example.test",
      path: "/api/auth/me",
      authenticated: true,
    });
    expect(mismatch.ok).toBe(false);

    const protocolEscape = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "//evil.example.test/steal",
      authenticated: true,
    });
    expect(protocolEscape.ok).toBe(false);

    const insecureHttp = await proxy.request({
      profileId: "insecure-id",
      endpoint: "http://192.168.1.9:3000",
      path: "/api/auth/me",
    });
    expect(insecureHttp.ok).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("clears token atomically on 401 only when still current and notifies renderer", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "stale-token");

    const unauthorizedEvents: AuthUnauthorizedEvent[] = [];
    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (ev) => unauthorizedEvents.push(ev),
      fetch: async () => {
        // Simulate newer token landing while 401 is in flight
        await tokenStore.setToken("profile-a", "fresh-token");
        return Response.json({ success: false, error: "Expired" }, { status: 401 });
      },
    });

    const res1 = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/me",
      authenticated: true,
    });
    expect(res1).toMatchObject({ ok: false, status: 401, unauthorized: true });
    expect(unauthorizedEvents[0]).toMatchObject({
      profileId: "profile-a",
      cleared: false,
      reason: "unauthorized",
    });
    expect(await tokenStore.getToken("profile-a")).toBe("fresh-token");

    // Now when 401 matches the current token, it clears cleanly
    const proxy2 = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (ev) => unauthorizedEvents.push(ev),
      fetch: async () => Response.json({ success: false, error: "Invalid" }, { status: 401 }),
    });
    const res2 = await proxy2.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/me",
      authenticated: true,
    });
    expect(res2).toMatchObject({ ok: false, status: 401, unauthorized: true });
    expect(unauthorizedEvents[1]).toMatchObject({
      profileId: "profile-a",
      cleared: true,
      reason: "unauthorized",
    });
    expect(await tokenStore.getToken("profile-a")).toBeNull();
  });

  it("does not clear token on unauthenticated 401 login failures", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "existing-token");
    const onUnauthorized = vi.fn();

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized,
      fetch: async () =>
        Response.json({ success: false, error: "用户名或密码错误" }, { status: 401 }),
    });

    const loginRes = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/login",
      method: "POST",
      body: { username: "u", password: "bad" },
      authenticated: false,
    });

    expect(loginRes).toEqual({ ok: false, status: 401, message: "用户名或密码错误" });
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(await tokenStore.getToken("profile-a")).toBe("existing-token");
  });

  it("uploads multipart payloads from base64, bytes, and approved paths only", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "upload-token");

    const approvedFile = join(dir, "notes.txt");
    await writeFile(approvedFile, "hello workspace", "utf8");

    const uploadedFiles: Array<{ name: string; content: string; sessionId: unknown }> = [];
    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      isApprovedFilePath: (p) => p === approvedFile,
      fetch: async (_input, init) => {
        const fd = init?.body as FormData;
        const file = fd.get("file") as File;
        uploadedFiles.push({
          name: file.name,
          content: await file.text(),
          sessionId: fd.get("sessionId"),
        });
        return Response.json({ success: true, data: { documentId: 7 } });
      },
    });

    const unapproved = await proxy.uploadMultipart({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/documents/upload",
      file: { name: "secret.txt", filePath: join(dir, "unapproved.txt") },
    });
    expect(unapproved.ok).toBe(false);

    const fromApprovedPath = await proxy.uploadMultipart<{ documentId: number }>({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/documents/upload",
      file: { name: "notes.txt", mimeType: "text/plain", filePath: approvedFile },
      fields: { sessionId: "12" },
    });
    expect(fromApprovedPath).toEqual({ ok: true, status: 200, data: { documentId: 7 } });

    const fromBase64 = await proxy.uploadMultipart<{ documentId: number }>({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/documents/upload",
      file: {
        name: "b64.txt",
        mimeType: "text/plain",
        base64: Buffer.from("from-b64").toString("base64"),
      },
    });
    expect(fromBase64.ok).toBe(true);

    expect(uploadedFiles).toEqual([
      { name: "notes.txt", content: "hello workspace", sessionId: "12" },
      { name: "b64.txt", content: "from-b64", sessionId: null },
    ]);
  });

  it("streams UTF-8 SSE lines across chunk splits and flushes trailing EOF line", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "stream-token");

    const events: ProxyStreamEvent[] = [];
    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onStreamEvent: (ev) => events.push(ev),
      fetch: async () =>
        createSseResponse([
          'data: {"type":"content",',
          '"content":"你好"}\r\n\r\ndata: [DO',
          "NE]",
        ]),
    });

    const startRes = await proxy.streamStart({
      streamId: "s-1",
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/chat/stream",
      body: { sessionId: 1, content: "hi" },
    });
    expect(startRes).toEqual({ ok: true });

    await vi.waitFor(() => {
      expect(events.some((e) => e.type === "end")).toBe(true);
    });

    expect(events).toEqual([
      { streamId: "s-1", type: "line", line: 'data: {"type":"content","content":"你好"}' },
      { streamId: "s-1", type: "line", line: "" },
      { streamId: "s-1", type: "line", line: "data: [DONE]" },
      { streamId: "s-1", type: "end" },
    ]);
    expect(proxy.activeStreamCount()).toBe(0);
  });

  it("guards aichat-media:// Bearer header to same-origin and strips across redirects", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "media-token");

    const requests: Array<{ url: string; auth: string | null }> = [];
    const proxy = createApiProxy({
      tokenStore,
      getProfile: (id) => (id === "profile-a" ? PROFILE_A : null),
      fetch: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        requests.push({ url, auth: headers.get("Authorization") });

        if (url === "https://a.example.test/subpath/api/redirect-out") {
          return new Response(null, {
            status: 302,
            headers: { Location: "https://cdn.other.test/image.png" },
          });
        }
        return new Response("img-bytes", {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Content-Encoding": "gzip",
            "Content-Length": "999",
          },
        });
      },
    });

    // Relative asset resolves against profile endpoint & attaches Bearer
    const sameOriginRes = await proxy.handleMediaProtocol({
      url: `aichat-media://asset?profileId=profile-a&url=${encodeURIComponent("/api/artifacts/1/download")}`,
    });
    expect(sameOriginRes.status).toBe(200);
    expect(sameOriginRes.headers.get("content-type")).toBe("image/png");
    expect(sameOriginRes.headers.has("content-encoding")).toBe(false);
    expect(sameOriginRes.headers.has("content-length")).toBe(false);

    // Redirecting cross-origin drops Authorization on the redirected hop
    const redirectRes = await proxy.handleMediaProtocol({
      url: `aichat-media://asset?profileId=profile-a&url=${encodeURIComponent("https://a.example.test/subpath/api/redirect-out")}`,
    });
    expect(redirectRes.status).toBe(200);

    // Direct cross-origin URL never receives Authorization
    await proxy.handleMediaProtocol({
      url: `aichat-media://asset?profileId=profile-a&url=${encodeURIComponent("https://thirdparty.test/avatar.png")}`,
    });

    expect(requests).toEqual([
      { url: "https://a.example.test/subpath/api/artifacts/1/download", auth: "Bearer media-token" },
      { url: "https://a.example.test/subpath/api/redirect-out", auth: "Bearer media-token" },
      { url: "https://cdn.other.test/image.png", auth: null },
      { url: "https://thirdparty.test/avatar.png", auth: null },
    ]);

    // Blocks insecure non-loopback HTTP media and non-http schemes
    const insecureMedia = await proxy.handleMediaProtocol({
      url: `aichat-media://asset?profileId=profile-a&url=${encodeURIComponent("http://192.168.1.99/img.png")}`,
    });
    expect(insecureMedia.status).toBe(403);

    const badSchemeMedia = await proxy.handleMediaProtocol({
      url: `aichat-media://asset?profileId=profile-a&url=${encodeURIComponent("javascript:alert(1)")}`,
    });
    expect(badSchemeMedia.status).toBe(400);
  });

  it("handles 401/non-OK before streaming and aborts active streams via streamAbort/abortAllStreams", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "stream-token");
    const unauthorizedEvents: AuthUnauthorizedEvent[] = [];
    const streamEvents: ProxyStreamEvent[] = [];

    const proxyFail = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (ev) => unauthorizedEvents.push(ev),
      fetch: async () => Response.json({ success: false, error: "Token revoked" }, { status: 401 }),
    });

    const unauthStart = await proxyFail.streamStart({
      streamId: "s-unauth",
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/chat/stream",
      body: {},
    });
    expect(unauthStart).toEqual({
      ok: false,
      status: 401,
      message: "Token revoked",
      unauthorized: true,
    });
    expect(unauthorizedEvents[0]).toMatchObject({
      profileId: "profile-a",
      cleared: true,
      reason: "unauthorized",
    });

    await tokenStore.setToken("profile-a", "stream-token-2");
    const proxyAbort = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onStreamEvent: (ev) => streamEvents.push(ev),
      fetch: async (_input, init) => {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"content","content":"hi"}\n'));
            init?.signal?.addEventListener("abort", () => controller.error(new Error("Aborted")), {
              once: true,
            });
          },
        });
        return new Response(stream, { status: 200 });
      },
    });

    await proxyAbort.streamStart({
      streamId: "s-1",
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/chat/stream",
      body: {},
    });
    await proxyAbort.streamStart({
      streamId: "s-2",
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/chat/stream",
      body: {},
    });
    expect(proxyAbort.activeStreamCount()).toBe(2);

    proxyAbort.streamAbort("s-1");
    expect(proxyAbort.activeStreamCount()).toBe(1);

    proxyAbort.abortAllStreams();
    expect(proxyAbort.activeStreamCount()).toBe(0);

    await vi.waitFor(() => {
      expect(streamEvents.filter((e) => e.type === "end")).toHaveLength(2);
    });
  });

  it("captures login credentials in the main process and returns only user + signedIn", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    const credentialEvents: string[] = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: (id) => (id === "profile-a" ? PROFILE_A : null),
      onCredentialStored: (event) => credentialEvents.push(event.profileId),
      fetch: async () =>
        Response.json({ success: true, data: { user: { id: 9 }, token: "login-secret" } }),
    });

    // Alternate spelling still resolves to the same credential route.
    const res = await proxy.request<{ user: { id: number }; signedIn: boolean; token?: string }>({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/API/Auth/Login/?next=%2Fsessions",
      method: "POST",
      body: { username: "u", password: "p" },
      authenticated: false,
    });

    expect(res).toEqual({
      ok: true,
      status: 200,
      data: { user: { id: 9 }, signedIn: true },
    });
    expect((res as { data: { token?: string } }).data.token).toBeUndefined();
    expect(await tokenStore.getToken("profile-a")).toBe("login-secret");
    expect(credentialEvents).toEqual(["profile-a"]);
  });

  it("reports pending registration without storing any credential", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    const credentialEvents: string[] = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: (id) => (id === "profile-a" ? PROFILE_A : null),
      onCredentialStored: (event) => credentialEvents.push(event.profileId),
      fetch: async () =>
        Response.json({ success: true, data: { user: { id: 10 }, message: "等待审批" } }),
    });

    const res = await proxy.request<{ user: { id: number }; signedIn: boolean }>({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/register",
      method: "POST",
      body: { username: "u", password: "p" },
      authenticated: false,
    });

    expect(res).toEqual({
      ok: true,
      status: 200,
      data: { user: { id: 10 }, message: "等待审批", signedIn: false },
    });
    expect(await tokenStore.hasToken("profile-a")).toBe(false);
    expect(credentialEvents).toEqual([]);
  });

  it("fails closed for authenticated calls whose profile no longer exists", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("removed-profile", "orphan-token");
    const fetchSpy = vi.fn<typeof fetch>();

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => null,
      fetch: fetchSpy,
    });

    const requestRes = await proxy.request({
      profileId: "removed-profile",
      endpoint: "https://anywhere.example.test",
      path: "/api/auth/me",
      authenticated: true,
    });
    expect(requestRes).toMatchObject({ ok: false, status: null });

    const streamRes = await proxy.streamStart({
      streamId: "s-orphan",
      profileId: "removed-profile",
      endpoint: "https://anywhere.example.test",
      path: "/api/chat/stream",
      body: {},
    });
    expect(streamRes).toMatchObject({ ok: false, status: null });

    const uploadRes = await proxy.uploadMultipart({
      profileId: "removed-profile",
      endpoint: "https://anywhere.example.test",
      path: "/api/documents/upload",
      file: { name: "a.txt", base64: Buffer.from("a").toString("base64") },
    });
    expect(uploadRes).toMatchObject({ ok: false, status: null });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(proxy.activeStreamCount()).toBe(0);
    // The orphan token is not sent anywhere and stays in the store for an explicit re-login.
    expect(await tokenStore.getToken("removed-profile")).toBe("orphan-token");
  });

  it("keeps unauthenticated pre-save branding requests working without credentials", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    const seenHeaders: Array<string | null> = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => null,
      fetch: async (_input, init) => {
        seenHeaders.push(new Headers(init?.headers).get("Authorization"));
        return Response.json({ success: true, data: { brand_text: "New Server" } });
      },
    });

    const res = await proxy.request<{ brand_text: string }>({
      profileId: "__probe__",
      endpoint: "https://brand-new.example.test",
      path: "/api/settings/branding",
    });

    expect(res).toEqual({ ok: true, status: 200, data: { brand_text: "New Server" } });
    expect(seenHeaders).toEqual([null]);
  });

  it("refuses to store credentials when the profile disappears while login is in flight", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    let profileLookups = 0;

    const proxy = createApiProxy({
      tokenStore,
      getProfile: (id) => {
        profileLookups += 1;
        return profileLookups === 1 && id === "profile-a" ? PROFILE_A : null;
      },
      fetch: async () =>
        Response.json({ success: true, data: { user: { id: 12 }, token: "late-token" } }),
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/login",
      method: "POST",
      body: { username: "u", password: "p" },
    });

    expect(res).toEqual({
      ok: false,
      status: null,
      message: "服务器配置已变更，请重新登录。",
    });
    expect(await tokenStore.hasToken("profile-a")).toBe(false);
  });

  it("refuses to store credentials when the profile endpoint moved while login is in flight", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    let profileLookups = 0;

    const proxy = createApiProxy({
      tokenStore,
      getProfile: (id) => {
        profileLookups += 1;
        if (id !== "profile-a") return null;
        return profileLookups === 1
          ? PROFILE_A
          : { ...PROFILE_A, endpoint: "https://replacement.example.test" };
      },
      fetch: async () =>
        Response.json({ success: true, data: { user: { id: 13 }, token: "moved-token" } }),
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/login",
      method: "POST",
      body: { username: "u", password: "p" },
    });

    expect(res).toEqual({
      ok: false,
      status: null,
      message: "服务器配置已变更，请重新登录。",
    });
    expect(await tokenStore.hasToken("profile-a")).toBe(false);
  });

  it("fails login with a clear message when OS credential encryption is unavailable", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTokenStore({
      filePath: join(dir, "tokens.json"),
      crypto: {
        isEncryptionAvailable: () => false,
        encryptString: () => {
          throw new Error("encryption should not be attempted");
        },
        decryptString: () => {
          throw new Error("decryption should not be attempted");
        },
      },
    });
    const proxy = createApiProxy({
      tokenStore,
      getProfile: (id) => (id === "profile-a" ? PROFILE_A : null),
      fetch: async () =>
        Response.json({ success: true, data: { user: { id: 14 }, token: "secret" } }),
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/login",
      method: "POST",
      body: { username: "u", password: "p" },
    });

    expect(res).toEqual({
      ok: false,
      status: null,
      message:
        "当前系统的安全凭据存储不可用，无法保存登录状态。请检查系统钥匙串或凭据管理器后重试。",
    });
    expect(await tokenStore.hasToken("profile-a")).toBe(false);
  });

  it("reports a local credential write failure instead of leaking or silently signing in", async () => {
    const failingStore = {
      getToken: async () => null,
      clearTokenIfCurrent: async () => false,
      setToken: async () => {
        throw new Error("disk full");
      },
    };
    const proxy = createApiProxy({
      tokenStore: failingStore,
      getProfile: (id) => (id === "profile-a" ? PROFILE_A : null),
      fetch: async () =>
        Response.json({ success: true, data: { user: { id: 11 }, token: "login-secret" } }),
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/login",
      method: "POST",
      body: { username: "u", password: "p" },
    });

    expect(res).toEqual({
      ok: false,
      status: null,
      message: "无法在本机保存登录凭据，请检查磁盘后重试。",
    });
  });

  it("rejects credential routes that are not bound to a saved profile", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    const fetchSpy = vi.fn<typeof fetch>();
    const credentialEvents: string[] = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => null,
      onCredentialStored: (event) => credentialEvents.push(event.profileId),
      fetch: fetchSpy,
    });

    const loginRes = await proxy.request({
      profileId: "unknown-profile",
      endpoint: "https://login-target.example.test",
      path: "/api/auth/login",
      method: "POST",
      body: { username: "u", password: "p" },
      authenticated: false,
    });
    expect(loginRes).toMatchObject({ ok: false, status: null });

    const registerRes = await proxy.request({
      profileId: "",
      endpoint: "https://login-target.example.test",
      path: "/api/auth/register",
      method: "POST",
      body: { username: "u", password: "p" },
    });
    expect(registerRes).toMatchObject({ ok: false, status: null });

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(credentialEvents).toEqual([]);
  });

  it("only trusts the saved profile record for non-loopback HTTP risk approval", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("http-profile", "http-token");
    const insecureProfile: ServerProfile = {
      id: "http-profile",
      name: "LAN Server",
      endpoint: "http://192.168.1.9:3000",
      lastConnectedAt: "2026-01-01T00:00:00.000Z",
    };
    const requests: string[] = [];
    const fetchImpl = async (input: Parameters<typeof fetch>[0]) => {
      requests.push(String(input));
      return Response.json({ success: true, data: { ok: true } });
    };

    const unconfirmedProxy = createApiProxy({
      tokenStore,
      getProfile: (id) => (id === "http-profile" ? insecureProfile : null),
      fetch: fetchImpl as typeof fetch,
    });
    const rejectedByRendererFlag = await unconfirmedProxy.request({
      profileId: "http-profile",
      endpoint: insecureProfile.endpoint,
      path: "/api/auth/me",
      authenticated: true,
      allowInsecure: true,
    });
    expect(rejectedByRendererFlag).toMatchObject({ ok: false, status: null });

    const confirmedProxy = createApiProxy({
      tokenStore,
      getProfile: (id) =>
        id === "http-profile" ? { ...insecureProfile, allowInsecure: true } : null,
      fetch: fetchImpl as typeof fetch,
    });
    const allowedByStoredRecord = await confirmedProxy.request({
      profileId: "http-profile",
      endpoint: insecureProfile.endpoint,
      path: "/api/auth/me",
      authenticated: true,
    });
    expect(allowedByStoredRecord).toMatchObject({ ok: true, status: 200 });

    // Pre-save public probing keeps the renderer-confirmed insecure contract.
    const probeProxy = createApiProxy({
      tokenStore,
      getProfile: () => null,
      fetch: fetchImpl as typeof fetch,
    });
    const publicProbe = await probeProxy.request({
      profileId: "__probe__",
      endpoint: "http://192.168.1.9:3000",
      path: "/api/settings/branding",
      allowInsecure: true,
    });
    expect(publicProbe).toMatchObject({ ok: true, status: 200 });

    expect(requests).toEqual([
      "http://192.168.1.9:3000/api/auth/me",
      "http://192.168.1.9:3000/api/settings/branding",
    ]);
  });

  it("never derives media credentials from a renderer-supplied endpoint", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("removed-profile", "orphan-token");
    const requests: Array<{ url: string; auth: string | null }> = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => null,
      fetch: async (input, init) => {
        requests.push({ url: String(input), auth: new Headers(init?.headers).get("Authorization") });
        return new Response("img", { status: 200, headers: { "Content-Type": "image/png" } });
      },
    });

    const absolute = await proxy.fetchMedia({
      profileId: "removed-profile",
      endpoint: "https://anywhere.example.test",
      rawUrl: "https://anywhere.example.test/avatar.png",
    });
    expect(absolute.ok).toBe(true);

    const relative = await proxy.fetchMedia({
      profileId: "removed-profile",
      endpoint: "https://anywhere.example.test",
      rawUrl: "/api/artifacts/1/download",
    });
    expect(relative).toMatchObject({ ok: false, status: 404 });

    expect(requests).toEqual([{ url: "https://anywhere.example.test/avatar.png", auth: null }]);
  });

  it("sends X-Client-Type: desktop and X-Device-Name on login/register and strips both tokens", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    const seenHeaders: Array<{ url: string; clientType: string | null; deviceName: string | null }> = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: (id) => (id === "profile-a" ? PROFILE_A : null),
      deviceName: "Desktop (win32 / dev-box)",
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        seenHeaders.push({
          url: String(input),
          clientType: headers.get("X-Client-Type"),
          deviceName: headers.get("X-Device-Name"),
        });
        return Response.json({
          success: true,
          data: {
            user: { id: 1, username: "alice" },
            token: "access-from-login",
            refreshToken: "refresh-from-login",
            accessExpiresAt: "2026-12-03T01:00:00.000Z",
            refreshExpiresAt: "2027-01-01T00:00:00.000Z",
            sessionId: "sess-abc",
          },
        });
      },
    });

    const res = await proxy.request<Record<string, unknown>>({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/login",
      method: "POST",
      body: { username: "alice", password: "pw" },
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.data.token).toBeUndefined();
      expect(res.data.refreshToken).toBeUndefined();
      expect(res.data.signedIn).toBe(true);
    }
    expect(seenHeaders).toEqual([
      {
        url: "https://a.example.test/subpath/api/auth/login",
        clientType: "desktop",
        deviceName: "Desktop (win32 / dev-box)",
      },
    ]);
    expect(await tokenStore.getCredentials("profile-a")).toEqual({
      accessToken: "access-from-login",
      refreshToken: "refresh-from-login",
      accessExpiresAt: "2026-12-03T01:00:00.000Z",
      refreshExpiresAt: "2027-01-01T00:00:00.000Z",
      sessionId: "sess-abc",
    });
  });

  it("single-flights concurrent 401 refreshes and replays REST, multipart, SSE, and aichat-media:// once", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "expired-access",
      refreshToken: "valid-refresh-1",
    });

    let refreshCalls = 0;
    const onUnauthorized = vi.fn();
    const streamEvents: ProxyStreamEvent[] = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: (id) => (id === "profile-a" ? PROFILE_A : null),
      onUnauthorized,
      onStreamEvent: (ev) => streamEvents.push(ev),
      fetch: async (input, init) => {
        const url = String(input);
        const headers = new Headers(init?.headers);
        if (url.endsWith("/api/auth/refresh")) {
          refreshCalls += 1;
          const body = JSON.parse(String(init?.body)) as { refreshToken?: string };
          expect(body.refreshToken).toBe("valid-refresh-1");
          await new Promise((resolve) => setTimeout(resolve, 20));
          return Response.json({
            success: true,
            data: {
              user: { id: 1, username: "alice" },
              token: "fresh-access-2",
              refreshToken: "valid-refresh-2",
              accessExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshExpiresAt: "2099-02-01T00:00:00.000Z",
              sessionId: "sess-1",
            },
          });
        }

        if (headers.get("Authorization") !== "Bearer fresh-access-2") {
          return Response.json(
            { success: false, error: "Token expired", code: "AUTH_TOKEN_EXPIRED" },
            { status: 401 },
          );
        }

        if (url.endsWith("/api/chat/stream")) {
          return createSseResponse(['data: {"type":"content","content":"replayed"}\ndata: [DONE]\n']);
        }
        if (url.endsWith("/api/documents/upload")) {
          const fd = init?.body as FormData;
          const file = fd.get("file") as File;
          return Response.json({ success: true, data: { uploaded: await file.text() } });
        }
        if (url.endsWith("/api/artifacts/1.png")) {
          return new Response("png-bytes", { status: 200, headers: { "Content-Type": "image/png" } });
        }
        return Response.json({ success: true, data: { url } });
      },
    });

    const [rest1, rest2, uploadRes, streamRes, mediaRes] = await Promise.all([
      proxy.request<{ url: string }>({
        profileId: "profile-a",
        endpoint: PROFILE_A.endpoint,
        path: "/api/sessions",
        authenticated: true,
      }),
      proxy.request<{ url: string }>({
        profileId: "profile-a",
        endpoint: PROFILE_A.endpoint,
        path: "/api/catalog/models",
        authenticated: true,
      }),
      proxy.uploadMultipart<{ uploaded: string }>({
        profileId: "profile-a",
        endpoint: PROFILE_A.endpoint,
        path: "/api/documents/upload",
        file: {
          name: "doc.txt",
          mimeType: "text/plain",
          base64: Buffer.from("replay-body").toString("base64"),
        },
      }),
      proxy.streamStart({
        streamId: "s-replay",
        profileId: "profile-a",
        endpoint: PROFILE_A.endpoint,
        path: "/api/chat/stream",
        body: { sessionId: 1, content: "hello" },
      }),
      proxy.handleMediaProtocol({
        url: `aichat-media://asset?profileId=profile-a&url=${encodeURIComponent("/api/artifacts/1.png")}`,
      }),
    ]);

    expect(refreshCalls).toBe(1);
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(rest1).toMatchObject({ ok: true, status: 200 });
    expect(rest2).toMatchObject({ ok: true, status: 200 });
    expect(uploadRes).toEqual({ ok: true, status: 200, data: { uploaded: "replay-body" } });
    expect(streamRes).toEqual({ ok: true });
    expect(mediaRes.status).toBe(200);
    expect(await mediaRes.text()).toBe("png-bytes");

    await vi.waitFor(() => {
      expect(streamEvents.some((e) => e.type === "end")).toBe(true);
    });
    expect(await tokenStore.getCredentials("profile-a")).toMatchObject({
      accessToken: "fresh-access-2",
      refreshToken: "valid-refresh-2",
    });
  });

  it("preserves existing refreshToken when refresh omits refreshToken on grace-window hit", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "expired-access",
      refreshToken: "grace-refresh-token",
    });

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/api/auth/refresh")) {
          return Response.json({
            success: true,
            data: {
              user: { id: 1 },
              token: "grace-access-2",
              accessExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshExpiresAt: "2099-02-01T00:00:00.000Z",
              sessionId: "sess-1",
            },
          });
        }
        const auth = new Headers(init?.headers).get("Authorization");
        if (auth !== "Bearer grace-access-2") {
          return Response.json({ success: false, code: "AUTH_TOKEN_EXPIRED" }, { status: 401 });
        }
        return Response.json({ success: true, data: { ok: true } });
      },
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/me",
      authenticated: true,
    });
    expect(res).toEqual({ ok: true, status: 200, data: { ok: true } });
    expect(await tokenStore.getCredentials("profile-a")).toMatchObject({
      accessToken: "grace-access-2",
      refreshToken: "grace-refresh-token",
    });
  });

  it("preserves credentials on transient 5xx or network failure during refresh", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "expired-access",
      refreshToken: "still-good-refresh",
    });
    const onUnauthorized = vi.fn();

    const proxy503 = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized,
      fetch: async (input) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          return Response.json({ success: false, error: "Upstream unavailable" }, { status: 503 });
        }
        return Response.json({ success: false, code: "AUTH_TOKEN_EXPIRED" }, { status: 401 });
      },
    });

    const res503 = await proxy503.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/me",
      authenticated: true,
    });
    expect(res503).toMatchObject({ ok: false, status: 503 });
    expect((res503 as { unauthorized?: boolean }).unauthorized).toBeUndefined();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(await tokenStore.getCredentials("profile-a")).toMatchObject({
      accessToken: "expired-access",
      refreshToken: "still-good-refresh",
    });

    const proxyNetErr = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized,
      fetch: async (input) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          throw new TypeError("fetch failed");
        }
        return Response.json({ success: false, code: "AUTH_TOKEN_EXPIRED" }, { status: 401 });
      },
    });
    const resNet = await proxyNetErr.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/me",
      authenticated: true,
    });
    expect(resNet).toMatchObject({ ok: false, status: null });
    expect((resNet as { unauthorized?: boolean }).unauthorized).toBeUndefined();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect((await tokenStore.getCredentials("profile-a"))?.refreshToken).toBe("still-good-refresh");
  });

  it("clears credentials and emits reason on terminal 401/403 from /api/auth/refresh", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "expired-access",
      refreshToken: "revoked-refresh",
    });
    const unauthorizedEvents: AuthUnauthorizedEvent[] = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (ev) => unauthorizedEvents.push(ev),
      fetch: async (input) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          return Response.json(
            { success: false, error: "Session revoked", code: "AUTH_SESSION_REVOKED" },
            { status: 403 },
          );
        }
        return Response.json({ success: false, code: "AUTH_TOKEN_EXPIRED" }, { status: 401 });
      },
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/me",
      authenticated: true,
    });
    expect(res).toMatchObject({ ok: false, status: 401, unauthorized: true });
    expect(unauthorizedEvents).toEqual([
      {
        profileId: "profile-a",
        cleared: true,
        reason: "revoked",
        message: "Session revoked",
      },
    ]);
    expect(await tokenStore.getCredentials("profile-a")).toBeNull();
  });

  it("never clears or refreshes on AUTH_PASSWORD_INCORRECT and never wipes session on lone legacy media 401", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "active-access",
      refreshToken: "active-refresh",
    });
    const onUnauthorized = vi.fn();
    let refreshCalled = false;

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized,
      fetch: async (input) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          refreshCalled = true;
        }
        return Response.json(
          { success: false, error: "当前密码错误", code: "AUTH_PASSWORD_INCORRECT" },
          { status: 401 },
        );
      },
    });

    const pwRes = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/password",
      method: "PUT",
      body: { currentPassword: "wrong", newPassword: "next" },
      authenticated: true,
    });
    expect(pwRes).toEqual({
      ok: false,
      status: 401,
      message: "当前密码错误",
      code: "AUTH_PASSWORD_INCORRECT",
    });
    expect(refreshCalled).toBe(false);
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(await tokenStore.getToken("profile-a")).toBe("active-access");

    // Legacy token without refreshToken: lone media 401 must NOT wipe main session
    await tokenStore.setToken("profile-a", "legacy-only-token");
    const mediaProxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized,
      fetch: async () => new Response("Unauthorized", { status: 401 }),
    });
    const mediaRes = await mediaProxy.fetchMedia({
      profileId: "profile-a",
      rawUrl: "/api/artifacts/broken.png",
    });
    expect(mediaRes).toMatchObject({ ok: false, status: 401 });
    expect((mediaRes as { unauthorized?: boolean }).unauthorized).toBeUndefined();
    expect(onUnauthorized).not.toHaveBeenCalled();
    expect(await tokenStore.getToken("profile-a")).toBe("legacy-only-token");
  });

  it("attaches stored refreshToken into /api/auth/logout body without exposing it to renderer", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "logout-access",
      refreshToken: "logout-refresh-secret",
    });

    let seenBody: unknown = null;
    let seenAuth: string | null = null;
    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      fetch: async (_input, init) => {
        seenAuth = new Headers(init?.headers).get("Authorization");
        seenBody = init?.body ? JSON.parse(String(init.body)) : null;
        return Response.json({ success: true });
      },
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/logout",
      method: "POST",
      authenticated: true,
    });
    expect(res).toEqual({ ok: true, status: 200, data: undefined });
    expect(seenAuth).toBe("Bearer logout-access");
    expect(seenBody).toEqual({ refreshToken: "logout-refresh-secret" });
  });

  it("proactively refreshes via ensureFreshSession when accessExpiresAt is near/past and reports unreadable store as transient", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    const now = Date.parse("2026-12-02T12:00:00.000Z");

    await tokenStore.setCredentials("profile-a", {
      accessToken: "soon-expiring-access",
      refreshToken: "refresh-1",
      accessExpiresAt: new Date(now + 60_000).toISOString(), // within 120s leeway
    });

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      now: () => now,
      fetch: async () =>
        Response.json({
          success: true,
          data: {
            user: { id: 1 },
            token: "proactive-access-2",
            refreshToken: "refresh-2",
            accessExpiresAt: new Date(now + 3600_000).toISOString(),
            refreshExpiresAt: new Date(now + 86400_000).toISOString(),
            sessionId: "sess-1",
          },
        }),
    });

    expect(await proxy.ensureFreshSession("profile-a")).toEqual({ status: "refreshed" });
    expect((await tokenStore.getCredentials("profile-a"))?.accessToken).toBe("proactive-access-2");
    // Now fresh (>120s remaining) -> skips network call
    expect(await proxy.ensureFreshSession("profile-a")).toEqual({ status: "fresh" });

    // Unreadable token store mid-session returns transient error, NOT unauthorized: true
    const unreadableFile = join(dir, "locked-tokens.json");
    await mkdir(unreadableFile);
    const lockedStore = createTokenStore({
      filePath: unreadableFile,
      crypto: createTestTokenCrypto(),
      retryDelaysMs: [0, 0, 0],
    });
    const lockedProxy = createApiProxy({
      tokenStore: lockedStore,
      getProfile: () => PROFILE_A,
      fetch: vi.fn(),
    });
    const lockedRes = await lockedProxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/me",
      authenticated: true,
    });
    expect(lockedRes).toMatchObject({ ok: false, status: null });
    expect((lockedRes as { unauthorized?: boolean }).unauthorized).toBeUndefined();
  });

  it("treats 403 AUTH_ACCOUNT_DISABLED and 423 AUTH_ACCOUNT_PENDING as terminal for dual-token sessions", async () => {
    const dir = await makeTempDir();
    const disabledStore = createTestTokenStore(join(dir, "disabled.json"));
    await disabledStore.setCredentials("profile-a", {
      accessToken: "disabled-access",
      refreshToken: "disabled-refresh",
      sessionId: "sess-1",
    });
    const disabledEvents: AuthUnauthorizedEvent[] = [];
    const disabledProxy = createApiProxy({
      tokenStore: disabledStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (event) => disabledEvents.push(event),
      fetch: async () =>
        Response.json(
          { success: false, code: "AUTH_ACCOUNT_DISABLED", error: "Account disabled" },
          { status: 403 },
        ),
    });

    const disabledRes = await disabledProxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/sessions",
      authenticated: true,
    });
    expect(disabledRes).toEqual({
      ok: false,
      status: 403,
      message: "当前账号已被禁用，请联系管理员。",
      unauthorized: true,
      code: "AUTH_ACCOUNT_DISABLED",
    });
    expect(disabledEvents).toEqual([
      {
        profileId: "profile-a",
        cleared: true,
        reason: "revoked",
        message: "当前账号已被禁用，请联系管理员。",
      },
    ]);
    expect(await disabledStore.getCredentials("profile-a")).toBeNull();

    const pendingStore = createTestTokenStore(join(dir, "pending.json"));
    await pendingStore.setCredentials("profile-a", {
      accessToken: "pending-access",
      refreshToken: "pending-refresh",
      sessionId: "sess-2",
    });
    const pendingEvents: AuthUnauthorizedEvent[] = [];
    const pendingProxy = createApiProxy({
      tokenStore: pendingStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (event) => pendingEvents.push(event),
      fetch: async () =>
        Response.json(
          { success: false, code: "AUTH_ACCOUNT_PENDING", error: "Account pending approval" },
          { status: 423 },
        ),
    });

    const pendingStart = await pendingProxy.streamStart({
      streamId: "s-pending",
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/chat/stream",
      body: {},
    });
    expect(pendingStart).toEqual({
      ok: false,
      status: 423,
      message: "当前账号正在等待管理员审核。",
      unauthorized: true,
      code: "AUTH_ACCOUNT_PENDING",
    });
    expect(pendingEvents).toEqual([
      {
        profileId: "profile-a",
        cleared: true,
        reason: "revoked",
        message: "当前账号正在等待管理员审核。",
      },
    ]);
    expect(await pendingStore.getCredentials("profile-a")).toBeNull();
    expect(pendingProxy.activeStreamCount()).toBe(0);
  });

  it("passes through a business 401 that survives a successful refresh instead of destroying the session", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "expired-access",
      refreshToken: "refresh-1",
      sessionId: "sess-1",
    });
    const unauthorizedEvents: AuthUnauthorizedEvent[] = [];
    const seenAuthorizations: (string | null)[] = [];
    let refreshCalls = 0;

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (event) => unauthorizedEvents.push(event),
      fetch: async (input, init) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          refreshCalls += 1;
          return Response.json({
            success: true,
            data: {
              user: { id: 1 },
              token: "fresh-access",
              refreshToken: "refresh-2",
              accessExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshExpiresAt: "2099-02-01T00:00:00.000Z",
              sessionId: "sess-1",
            },
          });
        }
        seenAuthorizations.push(new Headers(init?.headers).get("Authorization"));
        // 首次按过期码触发刷新；重放后服务端改以业务 401 拒绝，不是会话失效。
        if (seenAuthorizations.length === 1) {
          return Response.json(
            { success: false, code: "AUTH_TOKEN_EXPIRED", error: "Access token expired" },
            { status: 401 },
          );
        }
        return Response.json(
          { success: false, code: "SKILL_ACCESS_DENIED", error: "Skill 未在当前会话启用" },
          { status: 401 },
        );
      },
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/sessions/1/streams",
      method: "POST",
      body: {},
      authenticated: true,
    });

    expect(refreshCalls).toBe(1);
    expect(seenAuthorizations).toEqual([
      "Bearer expired-access",
      "Bearer fresh-access",
    ]);
    expect(res).toEqual({
      ok: false,
      status: 401,
      message: "Skill 未在当前会话启用",
      code: "SKILL_ACCESS_DENIED",
    });
    expect(unauthorizedEvents).toEqual([]);
    expect(await tokenStore.getCredentials("profile-a")).toMatchObject({
      accessToken: "fresh-access",
      refreshToken: "refresh-2",
      sessionId: "sess-1",
    });
  });

  it("does not replay a 401 with credentials that already belong to a different session", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "old-account-access",
      refreshToken: "old-account-refresh",
      sessionId: "sess-old",
    });
    const unauthorizedEvents: AuthUnauthorizedEvent[] = [];
    let refreshCalls = 0;

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (event) => unauthorizedEvents.push(event),
      fetch: async (input) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          refreshCalls += 1;
          return Response.json({ success: false, code: "AUTH_REFRESH_INVALID" }, { status: 401 });
        }
        // 请求在途期间退出旧账号并登录了新账号：凭据已换成另一个会话。
        await tokenStore.setCredentials("profile-a", {
          accessToken: "new-account-access",
          refreshToken: "new-account-refresh",
          sessionId: "sess-new",
        });
        return Response.json(
          { success: false, code: "AUTH_TOKEN_EXPIRED", error: "Access token expired" },
          { status: 401 },
        );
      },
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/sessions",
      authenticated: true,
    });

    expect(refreshCalls).toBe(0);
    expect(res).toMatchObject({ ok: false, status: 401 });
    expect((res as { unauthorized?: boolean }).unauthorized).toBeUndefined();
    expect(unauthorizedEvents).toEqual([]);
    expect(await tokenStore.getCredentials("profile-a")).toMatchObject({
      accessToken: "new-account-access",
      sessionId: "sess-new",
    });

    // 同一会话内令牌已被其它流程轮换：仍然用当前令牌重放一次。
    await tokenStore.setCredentials("profile-a", {
      accessToken: "rotated-access",
      refreshToken: "rotated-refresh",
      sessionId: "sess-same",
    });
    let rotatedReplayed = 0;
    const sameSessionProxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      fetch: async (input, init) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          throw new Error("must not refresh when the store already rotated");
        }
        if (new Headers(init?.headers).get("Authorization") !== "Bearer rotated-next-access") {
          await tokenStore.setCredentials("profile-a", {
            accessToken: "rotated-next-access",
            refreshToken: "rotated-next-refresh",
            sessionId: "sess-same",
          });
          return Response.json(
            { success: false, code: "AUTH_TOKEN_EXPIRED", error: "Access token expired" },
            { status: 401 },
          );
        }
        rotatedReplayed += 1;
        return Response.json({ success: true, data: { ok: true } });
      },
    });

    const replayRes = await sameSessionProxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/sessions",
      authenticated: true,
    });
    expect(rotatedReplayed).toBe(1);
    expect(replayRes).toEqual({ ok: true, status: 200, data: { ok: true } });
  });

  it("treats 423 AUTH_ACCOUNT_PENDING from /api/auth/refresh as terminal instead of transient", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "pending-access",
      refreshToken: "pending-refresh",
      sessionId: "sess-pending",
    });
    const unauthorizedEvents: AuthUnauthorizedEvent[] = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (event) => unauthorizedEvents.push(event),
      fetch: async (input) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          return Response.json(
            { success: false, code: "AUTH_ACCOUNT_PENDING", error: "Account pending approval" },
            { status: 423 },
          );
        }
        return Response.json(
          { success: false, code: "AUTH_TOKEN_EXPIRED", error: "Access token expired" },
          { status: 401 },
        );
      },
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/me",
      authenticated: true,
    });

    expect(res).toMatchObject({ ok: false, status: 401, unauthorized: true });
    expect(unauthorizedEvents).toEqual([
      {
        profileId: "profile-a",
        cleared: true,
        reason: "revoked",
        message: "当前账号正在等待管理员审核。",
      },
    ]);
    expect(await tokenStore.getCredentials("profile-a")).toBeNull();
    expect(await proxy.ensureFreshSession("profile-a")).toEqual({ status: "skipped" });
  });

  it("still clears the session when a replayed request after a successful refresh reports an explicit expiry", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "expired-access",
      refreshToken: "refresh-1",
      sessionId: "sess-1",
    });
    const unauthorizedEvents: AuthUnauthorizedEvent[] = [];
    const seenAuthorizations: (string | null)[] = [];
    let refreshCalls = 0;

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (event) => unauthorizedEvents.push(event),
      fetch: async (input, init) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          refreshCalls += 1;
          return Response.json({
            success: true,
            data: {
              user: { id: 1 },
              token: "fresh-access",
              refreshToken: "refresh-2",
              accessExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshExpiresAt: "2099-02-01T00:00:00.000Z",
              sessionId: "sess-1",
            },
          });
        }
        seenAuthorizations.push(new Headers(init?.headers).get("Authorization"));
        // 刚签发的访问令牌仍被判定过期：服务端明确给出的过期码必须按契约终止会话。
        return Response.json(
          { success: false, code: "AUTH_TOKEN_EXPIRED", error: "Access token expired" },
          { status: 401 },
        );
      },
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/sessions",
      authenticated: true,
    });

    expect(refreshCalls).toBe(1);
    expect(seenAuthorizations).toEqual(["Bearer expired-access", "Bearer fresh-access"]);
    expect(res).toMatchObject({
      ok: false,
      status: 401,
      unauthorized: true,
      code: "AUTH_TOKEN_EXPIRED",
    });
    expect(unauthorizedEvents).toHaveLength(1);
    expect(unauthorizedEvents[0]).toMatchObject({
      profileId: "profile-a",
      cleared: true,
      reason: "expired",
    });
    expect(await tokenStore.getCredentials("profile-a")).toBeNull();
  });

  it("keeps a dual-token session alive on a business 401 from a metadata subresource", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "dual-access",
      refreshToken: "dual-refresh",
      sessionId: "sess-1",
    });
    const unauthorizedEvents: AuthUnauthorizedEvent[] = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (event) => unauthorizedEvents.push(event),
      fetch: async (input) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          return Response.json({
            success: true,
            data: {
              user: { id: 1 },
              token: "rotated-access",
              refreshToken: "rotated-refresh",
              accessExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshExpiresAt: "2099-02-01T00:00:00.000Z",
              sessionId: "sess-1",
            },
          });
        }
        // 元数据子资源的业务 401：不是会话失效。
        return Response.json(
          { success: false, code: "WORKSPACE_FILE_FORBIDDEN", error: "文件不在当前会话工作区" },
          { status: 401 },
        );
      },
    });

    const res = await proxy.fetchMedia({
      profileId: "profile-a",
      rawUrl: "/api/chat/sessions/1/files?path=meta.json",
    });

    expect(res).toMatchObject({ ok: false, status: 401 });
    expect((res as { unauthorized?: boolean }).unauthorized).toBeUndefined();
    expect(unauthorizedEvents).toEqual([]);
    expect(await tokenStore.getCredentials("profile-a")).toMatchObject({
      sessionId: "sess-1",
    });
  });

  it("keeps credentials and reports a transient failure when /api/auth/refresh answers without a terminal code", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "expired-access",
      refreshToken: "still-valid-refresh",
      sessionId: "sess-1",
    });
    const unauthorizedEvents: AuthUnauthorizedEvent[] = [];

    for (const refreshReply of [
      { status: 403, body: { success: false, error: "Forbidden" } },
      { status: 423, body: { success: false, code: "GATEWAY_SOMETHING_NEW", error: "Locked" } },
      { status: 401, body: { success: false, error: "Unauthorized" } },
    ]) {
      const proxy = createApiProxy({
        tokenStore,
        getProfile: () => PROFILE_A,
        onUnauthorized: (event) => unauthorizedEvents.push(event),
        fetch: async (input) => {
          if (String(input).endsWith("/api/auth/refresh")) {
            return Response.json(refreshReply.body, { status: refreshReply.status });
          }
          return Response.json(
            { success: false, code: "AUTH_TOKEN_EXPIRED", error: "Access token expired" },
            { status: 401 },
          );
        },
      });

      const res = await proxy.request({
        profileId: "profile-a",
        endpoint: PROFILE_A.endpoint,
        path: "/api/sessions",
        authenticated: true,
      });
      expect(res).toMatchObject({ ok: false, status: refreshReply.status });
      expect((res as { unauthorized?: boolean }).unauthorized).toBeUndefined();
    }

    expect(unauthorizedEvents).toEqual([]);
    expect(await tokenStore.getCredentials("profile-a")).toMatchObject({
      accessToken: "expired-access",
      refreshToken: "still-valid-refresh",
      sessionId: "sess-1",
    });
  });

  it("does not fire a refresh or clear the session on business auth codes", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "business-access",
      refreshToken: "business-refresh",
      sessionId: "sess-1",
    });
    const unauthorizedEvents: AuthUnauthorizedEvent[] = [];
    let refreshCalls = 0;

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (event) => unauthorizedEvents.push(event),
      fetch: async (input) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          refreshCalls += 1;
          return Response.json({ success: true });
        }
        return Response.json(
          { success: false, code: "AUTH_INVALID_CREDENTIALS", error: "用户名或密码错误" },
          { status: 401 },
        );
      },
    });

    const res = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/auth/password",
      method: "PUT",
      body: { currentPassword: "wrong", newPassword: "next" },
      authenticated: true,
    });

    expect(refreshCalls).toBe(0);
    expect(res).toEqual({
      ok: false,
      status: 401,
      message: "用户名或密码错误",
      code: "AUTH_INVALID_CREDENTIALS",
    });
    expect(unauthorizedEvents).toEqual([]);
    expect(await tokenStore.getCredentials("profile-a")).toMatchObject({
      accessToken: "business-access",
    });

    // 未知结构码同样不触发刷新，直接透出并保留会话。
    const unknownCodeProxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      onUnauthorized: (event) => unauthorizedEvents.push(event),
      fetch: async (input) => {
        if (String(input).endsWith("/api/auth/refresh")) {
          refreshCalls += 1;
          return Response.json({ success: true });
        }
        return Response.json(
          { success: false, code: "WORKSPACE_FILE_FORBIDDEN", error: "文件不在当前会话工作区" },
          { status: 401 },
        );
      },
    });
    const unknownRes = await unknownCodeProxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/sessions/1/files?path=meta.json",
      authenticated: true,
    });
    expect(refreshCalls).toBe(0);
    expect(unknownRes).toEqual({
      ok: false,
      status: 401,
      message: "文件不在当前会话工作区",
      code: "WORKSPACE_FILE_FORBIDDEN",
    });
    expect(unauthorizedEvents).toEqual([]);
    expect(await tokenStore.getCredentials("profile-a")).toMatchObject({
      accessToken: "business-access",
    });
  });

  it("forwards If-None-Match / If-Modified-Since in handleMediaProtocol, uses no-store transport, and handles 304 null-body responses", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "media-token-304");

    const seenCalls: Array<{
      url: string;
      ifNoneMatch: string | null;
      ifModifiedSince: string | null;
      cache: string | undefined;
    }> = [];

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        seenCalls.push({
          url: String(input),
          ifNoneMatch: headers.get("If-None-Match"),
          ifModifiedSince: headers.get("If-Modified-Since"),
          cache: (init as (RequestInit & { cache?: string }) | undefined)?.cache,
        });

        if (String(input).endsWith("/api/catalog/models")) {
          return Response.json({ success: true, data: [] });
        }

        const emptyStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
        return new Response(emptyStream, {
          status: 200,
          headers: {
            "Cache-Control": "private, max-age=604800, immutable",
            ETag: '"v1-etag"',
            "Last-Modified": "Wed, 01 Dec 2026 00:00:00 GMT",
          },
        });
      },
    });

    await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/catalog/models",
      authenticated: true,
    });

    const proxy304 = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      fetch: async (input, init) => {
        const headers = new Headers(init?.headers);
        seenCalls.push({
          url: String(input),
          ifNoneMatch: headers.get("If-None-Match"),
          ifModifiedSince: headers.get("If-Modified-Since"),
          cache: (init as (RequestInit & { cache?: string }) | undefined)?.cache,
        });
        const upstreamStream = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
        const res = new Response(upstreamStream, {
          status: 200,
          headers: {
            "Cache-Control": "private, max-age=604800, immutable",
            ETag: '"v1-etag"',
            "Last-Modified": "Wed, 01 Dec 2026 00:00:00 GMT",
          },
        });
        Object.defineProperty(res, "status", { value: 304 });
        Object.defineProperty(res, "statusText", { value: "Not Modified" });
        return res;
      },
    });

    const mediaRes = await proxy304.handleMediaProtocol({
      url: `aichat-media://asset?profileId=profile-a&url=${encodeURIComponent("/chat-images/a.png")}&authEpoch=u1-e1`,
      headers: {
        "If-None-Match": '"v1-etag"',
        "If-Modified-Since": "Wed, 01 Dec 2026 00:00:00 GMT",
      },
    });

    expect(mediaRes.status).toBe(304);
    expect(mediaRes.body).toBeNull();
    expect(mediaRes.headers.get("etag")).toBe('"v1-etag"');
    expect(mediaRes.headers.get("last-modified")).toBe("Wed, 01 Dec 2026 00:00:00 GMT");
    expect(mediaRes.headers.get("cache-control")).toBe("private, max-age=604800, immutable");
    expect(seenCalls).toEqual([
      {
        url: "https://a.example.test/subpath/api/catalog/models",
        ifNoneMatch: null,
        ifModifiedSince: null,
        cache: "no-store",
      },
      {
        url: "https://a.example.test/subpath/chat-images/a.png",
        ifNoneMatch: '"v1-etag"',
        ifModifiedSince: "Wed, 01 Dec 2026 00:00:00 GMT",
        cache: "no-store",
      },
    ]);
  });

  it("passes raw JSON envelopes through for Web settings and reports raw error bodies", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "raw-token");

    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      fetch: async (input, init) => {
        const url = String(input);
        const method = (init?.method ?? "GET").toUpperCase();
        if (url.endsWith("/api/settings/system") && method === "GET") {
          return Response.json(
            { success: true, data: { brand_text: "Raw Studio" } },
            { headers: { "Content-Type": "application/json" } },
          );
        }
        return Response.json(
          { success: false, error: "字段校验失败" },
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      },
    });

    const success = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/settings/system",
      authenticated: true,
      rawEnvelope: true,
    });
    expect(success).toEqual({
      ok: true,
      status: 200,
      data: { success: true, data: { brand_text: "Raw Studio" } },
      contentType: "application/json",
    });

    const failure = await proxy.request({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/settings/system",
      method: "PUT",
      body: { brand_text: "" },
      authenticated: true,
      rawEnvelope: true,
    });
    expect(failure).toMatchObject({
      ok: false,
      status: 400,
      message: "字段校验失败",
      rawBody: { success: false, error: "字段校验失败" },
      contentType: "application/json",
    });
  });

  it("refuses raw envelopes on credential routes so plaintext tokens never leave the main process", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    const fetchSpy = vi.fn<typeof fetch>();
    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      fetch: fetchSpy,
    });

    for (const path of ["/api/auth/login", "/api/auth/register", "/api/auth/refresh"]) {
      const res = await proxy.request({
        profileId: "profile-a",
        endpoint: PROFILE_A.endpoint,
        path,
        method: "POST",
        body: { username: "alice", password: "secret" },
        rawEnvelope: true,
      });
      expect(res).toMatchObject({ ok: false, status: 400 });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns binary responses with content type and retries once after a 401 refresh", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setCredentials("profile-a", {
      accessToken: "expired-token",
      refreshToken: "valid-refresh-bin",
    });

    const exportCalls: Array<string | null> = [];
    let refreshCalls = 0;
    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      fetch: async (input, init) => {
        const url = String(input);
        if (url.endsWith("/api/auth/refresh")) {
          refreshCalls += 1;
          return Response.json({
            success: true,
            data: {
              user: { id: 1, username: "alice" },
              token: "fresh-token",
              refreshToken: "valid-refresh-bin",
              accessExpiresAt: "2099-01-01T00:00:00.000Z",
              refreshExpiresAt: "2099-02-01T00:00:00.000Z",
              sessionId: "sess-bin",
            },
          });
        }
        const auth = new Headers(init?.headers).get("Authorization");
        exportCalls.push(auth);
        if (auth === "Bearer expired-token") {
          return Response.json({ success: false, error: "Token expired" }, { status: 401 });
        }
        return new Response(new Uint8Array([1, 2, 3, 4]), {
          status: 200,
          headers: { "Content-Type": "application/pdf" },
        });
      },
    });

    const res = await proxy.request<Uint8Array>({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/exports/report",
      authenticated: true,
      responseType: "binary",
    });

    expect(res.ok).toBe(true);
    if (!res.ok) throw new Error("expected binary success");
    expect(res.contentType).toBe("application/pdf");
    expect(Array.from(res.data)).toEqual([1, 2, 3, 4]);
    expect(refreshCalls).toBe(1);
    expect(exportCalls).toEqual(["Bearer expired-token", "Bearer fresh-token"]);
  });

  it("requires the standard response mode for credential handling", async () => {
    const dir = await makeTempDir();
    const fetchSpy = vi.fn<typeof fetch>();
    const proxy = createApiProxy({
      tokenStore: createTestTokenStore(join(dir, "tokens.json")),
      getProfile: () => PROFILE_A,
      fetch: fetchSpy,
    });

    for (const path of ["/api/auth/login", "/api/auth/register", "/api/auth/refresh"]) {
      expect(await proxy.request({
        profileId: PROFILE_A.id,
        endpoint: PROFILE_A.endpoint,
        path,
        method: "POST",
        responseType: "binary",
      })).toMatchObject({ ok: false, status: 400 });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([200, 400])("cancels a binary download as soon as its body exceeds the limit (HTTP %s)", async (status) => {
    const dir = await makeTempDir();
    const chunk = new Uint8Array(1024 * 1024);
    const cancel = vi.fn();
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(chunk);
        if (++pulls === 60) controller.close();
      },
      cancel,
    });
    const proxy = createApiProxy({
      tokenStore: createTestTokenStore(join(dir, "tokens.json")),
      getProfile: () => PROFILE_A,
      fetch: async () => new Response(body, { status }),
    });

    expect(await proxy.request({
      profileId: PROFILE_A.id,
      endpoint: PROFILE_A.endpoint,
      path: "/api/exports/report",
      responseType: "binary",
    })).toMatchObject({ ok: false, status, message: "服务端响应体超过下载体积限制。" });
    expect(pulls).toBeLessThan(60);
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("uploads multiple files with repeated field entries and raw envelopes", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTestTokenStore(join(dir, "tokens.json"));
    await tokenStore.setToken("profile-a", "multi-token");

    const seenForms: Array<{ files: Array<{ name: string; text: string; field: string }>; tags: string[] }> = [];
    const proxy = createApiProxy({
      tokenStore,
      getProfile: () => PROFILE_A,
      fetch: async (_input, init) => {
        const fd = init?.body as FormData;
        const files: Array<{ name: string; text: string; field: string }> = [];
        for (const field of ["documents", "attachments"]) {
          for (const entry of fd.getAll(field)) {
            const file = entry as File;
            files.push({ name: file.name, text: await file.text(), field });
          }
        }
        seenForms.push({ files, tags: fd.getAll("tag").map(String) });
        return Response.json({ success: true, data: { accepted: files.length } });
      },
    });

    const res = await proxy.uploadMultipart({
      profileId: "profile-a",
      endpoint: PROFILE_A.endpoint,
      path: "/api/documents/batch",
      authenticated: true,
      rawEnvelope: true,
      files: [
        {
          fieldName: "documents",
          name: "a.txt",
          mimeType: "text/plain",
          bytes: new Uint8Array(Buffer.from("alpha", "utf8")),
        },
        {
          fieldName: "documents",
          name: "b.txt",
          mimeType: "text/plain",
          bytes: new Uint8Array(Buffer.from("beta", "utf8")),
        },
        {
          fieldName: "attachments",
          name: "c.txt",
          mimeType: "text/plain",
          base64: Buffer.from("gamma", "utf8").toString("base64"),
        },
      ],
      fieldEntries: [
        ["tag", "one"],
        ["tag", "two"],
      ],
    });

    expect(res).toEqual({
      ok: true,
      status: 200,
      data: { success: true, data: { accepted: 3 } },
      contentType: "application/json",
    });
    expect(seenForms).toHaveLength(1);
    expect(seenForms[0].tags).toEqual(["one", "two"]);
    expect(seenForms[0].files).toEqual([
      { name: "a.txt", text: "alpha", field: "documents" },
      { name: "b.txt", text: "beta", field: "documents" },
      { name: "c.txt", text: "gamma", field: "attachments" },
    ]);
  });
});
