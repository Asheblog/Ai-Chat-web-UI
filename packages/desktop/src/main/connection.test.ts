import { describe, expect, it, vi } from "vitest";
import {
  externalWebUrl,
  isCertificateError,
  isLoopbackHost,
  parseServerEndpoint,
  probeServerHealth,
} from "./connection";

describe("connection utilities", () => {
  it("recognizes loopback hostnames accurately", () => {
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("LOCALHOST")).toBe(true);
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);

    expect(isLoopbackHost("192.168.1.1")).toBe(false);
    expect(isLoopbackHost("chat.example.com")).toBe(false);
    expect(isLoopbackHost("localhost.example.com")).toBe(false);
  });

  it("normalizes valid http/https server endpoints with ports and subpaths", () => {
    expect(parseServerEndpoint(" Chat.Example.test:8443/ ")).toMatchObject({
      ok: true,
      endpoint: "https://chat.example.test:8443",
      origin: "https://chat.example.test:8443",
      insecure: false,
    });

    expect(parseServerEndpoint("https://chat.example.com/aichat/")).toMatchObject({
      ok: true,
      endpoint: "https://chat.example.com/aichat",
      origin: "https://chat.example.com",
      insecure: false,
    });

    expect(parseServerEndpoint("http://127.0.0.1:3000/sub/")).toMatchObject({
      ok: true,
      endpoint: "http://127.0.0.1:3000/sub",
      insecure: false,
    });

    expect(parseServerEndpoint("http://[::1]:3000")).toMatchObject({
      ok: true,
      endpoint: "http://[::1]:3000",
      insecure: false,
    });

    expect(parseServerEndpoint("http://192.168.1.4:3000/chat")).toMatchObject({
      ok: true,
      endpoint: "http://192.168.1.4:3000/chat",
      insecure: true,
    });

    expect(parseServerEndpoint("https://chat.example.com/sub/?q=1#hash")).toMatchObject({
      ok: true,
      endpoint: "https://chat.example.com/sub",
    });
  });

  it("rejects credentials, non-http schemes, whitespace, and backslashes", () => {
    const invalidInputs = [
      "",
      "   ",
      "https://user:pass@chat.example.com",
      "https://user@chat.example.com",
      "https://@chat.example.com",
      "ftp://chat.example.com",
      "file:///C:/secrets",
      "javascript:alert(1)",
      "data:text/html,hello",
      "http:/chat.example.com",
      "//chat.example.com",
      "https://chat example.com",
      "https://chat.example.com/\tfoo",
      "https://chat.example.com\\path",
    ];

    for (const input of invalidInputs) {
      const parsed = parseServerEndpoint(input);
      expect(parsed.ok, input).toBe(false);
      if (!parsed.ok) {
        expect(parsed.kind).toBe("invalid");
      }
    }
  });

  it("validates strict externalWebUrl values", () => {
    expect(externalWebUrl("https://github.com/Asheblog/Ai-Chat-web-UI")?.href).toBe(
      "https://github.com/Asheblog/Ai-Chat-web-UI",
    );
    expect(externalWebUrl("http://127.0.0.1:3000/docs")?.href).toBe(
      "http://127.0.0.1:3000/docs",
    );

    for (const bad of [
      "",
      "file:///C:/private",
      "javascript:alert(1)",
      "data:text/html,x",
      "https://u:p@example.com/",
      "https://@example.com/",
      "custom:action",
      "https://example.com\\bad",
    ]) {
      expect(externalWebUrl(bad), bad).toBeNull();
    }
  });

  it("identifies TLS/certificate errors across error message and cause chain", () => {
    expect(isCertificateError(new Error("net::ERR_CERT_AUTHORITY_INVALID"))).toBe(true);
    expect(isCertificateError({ cause: { code: "DEPTH_ZERO_SELF_SIGNED_CERT" } })).toBe(true);
    expect(isCertificateError({ cause: { message: "UNABLE_TO_VERIFY_LEAF_SIGNATURE" } })).toBe(
      true,
    );
    expect(isCertificateError(new Error("ERR_SSL_PROTOCOL_ERROR"))).toBe(true);
    expect(isCertificateError(new Error("ECONNREFUSED"))).toBe(false);
  });

  it("requires confirmation before probing non-loopback HTTP endpoints", async () => {
    const fetchSpy = vi.fn<typeof fetch>();

    const noConfirm = await probeServerHealth("http://192.168.1.4:3000", {
      fetch: fetchSpy,
    });
    expect(noConfirm).toMatchObject({
      ok: false,
      kind: "insecure",
      endpoint: "http://192.168.1.4:3000",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    const declined = await probeServerHealth("http://192.168.1.4:3000", {
      fetch: fetchSpy,
      confirmInsecure: async () => false,
    });
    expect(declined).toMatchObject({
      ok: false,
      kind: "insecure",
      endpoint: "http://192.168.1.4:3000",
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    fetchSpy.mockImplementation(async (url) => {
      if (String(url).endsWith("/api/settings/health")) {
        return Response.json({ success: true, data: { status: "healthy" } });
      }
      return Response.json({ success: true, data: { brand_text: "MyAIChat" } });
    });

    const confirmed = await probeServerHealth("http://192.168.1.4:3000", {
      fetch: fetchSpy,
      confirmInsecure: async () => true,
    });
    expect(confirmed).toEqual({
      ok: true,
      endpoint: "http://192.168.1.4:3000",
      allowInsecure: true,
      branding: { brand_text: "MyAIChat" },
    });
  });

  it("probes /api/settings/health without credentials or redirects and loads branding", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const result = await probeServerHealth("https://chat.example.com/subpath/", {
      fetch: async (url, init) => {
        calls.push({ url: String(url), init });
        if (String(url).endsWith("/api/settings/health")) {
          return Response.json({
            success: true,
            data: { status: "healthy", database: "connected" },
          });
        }
        return Response.json({
          success: true,
          data: { brand_text: "Campus AI", brand_primary: "#0F766E" },
        });
      },
    });

    expect(calls[0]?.url).toBe("https://chat.example.com/subpath/api/settings/health");
    expect(calls[0]?.init?.credentials).toBe("omit");
    expect(calls[0]?.init?.redirect).toBe("manual");
    expect(calls[0]?.init?.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1]?.url).toBe("https://chat.example.com/subpath/api/settings/branding");
    expect(result).toEqual({
      ok: true,
      endpoint: "https://chat.example.com/subpath",
      branding: { brand_text: "Campus AI", brand_primary: "#0F766E" },
    });
  });

  it("succeeds even if best-effort branding fetch fails", async () => {
    const result = await probeServerHealth("http://localhost:3000", {
      fetch: async (url) => {
        if (String(url).endsWith("/api/settings/health")) {
          return Response.json({ success: true, data: { status: "healthy" } });
        }
        throw new Error("network hiccup");
      },
    });
    expect(result).toEqual({
      ok: true,
      endpoint: "http://localhost:3000",
      branding: null,
    });
  });

  it("distinguishes certificate, not-aichat, and unreachable errors", async () => {
    const cert = await probeServerHealth("https://chat.example.com", {
      fetch: async () => {
        throw new Error("net::ERR_CERT_COMMON_NAME_INVALID");
      },
    });
    expect(cert).toMatchObject({ ok: false, kind: "certificate" });

    const redirect = await probeServerHealth("https://chat.example.com", {
      fetch: async () => new Response(null, { status: 302 }),
    });
    expect(redirect).toMatchObject({ ok: false, kind: "not-aichat" });

    const wrongBody = await probeServerHealth("https://chat.example.com", {
      fetch: async () => Response.json({ status: "ok" }),
    });
    expect(wrongBody).toMatchObject({ ok: false, kind: "not-aichat" });

    const server503 = await probeServerHealth("https://chat.example.com", {
      fetch: async () => new Response(null, { status: 503 }),
    });
    expect(server503).toMatchObject({ ok: false, kind: "unreachable" });

    const unhealthy = await probeServerHealth("https://chat.example.com", {
      fetch: async () =>
        Response.json({ success: true, data: { status: "unhealthy" } }),
    });
    expect(unhealthy).toMatchObject({ ok: false, kind: "unreachable" });

    const timedOut = await probeServerHealth("https://chat.example.com", {
      timeoutMs: 15,
      fetch: async (_url, init) =>
        new Promise((_, reject) => {
          init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), {
            once: true,
          });
        }),
    });
    expect(timedOut).toMatchObject({ ok: false, kind: "unreachable" });
  });
});
