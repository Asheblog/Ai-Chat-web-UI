import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ProxyStreamEvent } from "../shared/ipc-contract";
import type { ServerProfile } from "../shared/types";
import { createApiProxy } from "./api-proxy";
import { createTokenStore } from "./token-store";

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
    const tokenStore = createTokenStore({ filePath: join(dir, "tokens.json") });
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
    const tokenStore = createTokenStore({ filePath: join(dir, "tokens.json") });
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
    const tokenStore = createTokenStore({ filePath: join(dir, "tokens.json") });
    await tokenStore.setToken("profile-a", "stale-token");

    const unauthorizedEvents: Array<{ profileId: string; cleared: boolean }> = [];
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
    expect(unauthorizedEvents).toEqual([{ profileId: "profile-a", cleared: false }]);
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
    expect(unauthorizedEvents[1]).toEqual({ profileId: "profile-a", cleared: true });
    expect(await tokenStore.getToken("profile-a")).toBeNull();
  });

  it("does not clear token on unauthenticated 401 login failures", async () => {
    const dir = await makeTempDir();
    const tokenStore = createTokenStore({ filePath: join(dir, "tokens.json") });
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
    const tokenStore = createTokenStore({ filePath: join(dir, "tokens.json") });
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
    const tokenStore = createTokenStore({ filePath: join(dir, "tokens.json") });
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
    const tokenStore = createTokenStore({ filePath: join(dir, "tokens.json") });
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
    const tokenStore = createTokenStore({ filePath: join(dir, "tokens.json") });
    await tokenStore.setToken("profile-a", "stream-token");
    const unauthorizedEvents: Array<{ profileId: string; cleared: boolean }> = [];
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
    expect(unauthorizedEvents).toEqual([{ profileId: "profile-a", cleared: true }]);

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
});
