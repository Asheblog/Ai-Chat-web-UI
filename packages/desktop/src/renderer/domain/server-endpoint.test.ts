import { afterEach, describe, expect, it, vi } from "vitest";

import {
  buildHealthCheckUrl,
  checkServerHealth,
  composeServerEndpointInput,
  DEFAULT_ENDPOINT_PROTOCOL,
  extractProtocolFromInput,
  normalizeServerEndpoint,
  parseEndpointInput,
  resolveEndpointDraft,
} from "./server-endpoint";

describe("server-endpoint 协议解析、归一化与健康检查", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("extractProtocolFromInput 从输入开头识别 http/https 并剥离协议前缀", () => {
    expect(extractProtocolFromInput("https://chat.example.com")).toEqual({
      protocol: "https",
      hostInput: "chat.example.com",
    });
    expect(extractProtocolFromInput("  http://192.168.1.20:3001/sub/")).toEqual({
      protocol: "http",
      hostInput: "192.168.1.20:3001/sub/",
    });
    expect(extractProtocolFromInput("HTTPS://Example.COM/api")).toEqual({
      protocol: "https",
      hostInput: "Example.COM/api",
    });
    expect(extractProtocolFromInput("HTTP://")).toEqual({
      protocol: "http",
      hostInput: "",
    });
    expect(extractProtocolFromInput(" \n HTTP://192.168.1.20:3001/sub/\n ")).toEqual({
      protocol: "http",
      hostInput: "192.168.1.20:3001/sub/",
    });
    expect(extractProtocolFromInput("chat.example.com")).toBeNull();
    expect(extractProtocolFromInput("ftp://files.example.com")).toBeNull();
    expect(extractProtocolFromInput("")).toBeNull();
  });

  it("parseEndpointInput 拆分已保存地址并仅移除末尾多余斜杠", () => {
    expect(parseEndpointInput("")).toEqual({
      protocol: DEFAULT_ENDPOINT_PROTOCOL,
      hostInput: "",
    });
    expect(parseEndpointInput("   ", "http")).toEqual({
      protocol: "http",
      hostInput: "",
    });
    expect(parseEndpointInput("https://chat.example.com/")).toEqual({
      protocol: "https",
      hostInput: "chat.example.com",
    });
    expect(parseEndpointInput("HTTP://192.168.1.20:3001/sub///")).toEqual({
      protocol: "http",
      hostInput: "192.168.1.20:3001/sub",
    });
    expect(parseEndpointInput("127.0.0.1:3001", "http")).toEqual({
      protocol: "http",
      hostInput: "127.0.0.1:3001",
    });
  });

  it("composeServerEndpointInput 组合协议与域名并保留显式 scheme", () => {
    expect(composeServerEndpointInput("https", "")).toBe("");
    expect(composeServerEndpointInput("https", "   ")).toBe("");
    expect(composeServerEndpointInput("https", "///")).toBe("");
    expect(composeServerEndpointInput("https", "chat.example.com")).toBe(
      "https://chat.example.com",
    );
    expect(composeServerEndpointInput("http", "//192.168.1.20:3001")).toBe(
      "http://192.168.1.20:3001",
    );
    expect(composeServerEndpointInput("https", "http://192.168.1.20:3001")).toBe(
      "http://192.168.1.20:3001",
    );
    expect(composeServerEndpointInput("https", "ftp://files.example.com")).toBe(
      "ftp://files.example.com",
    );
  });

  it("normalizeServerEndpoint 保留合法子路径并拒绝凭据、非 http(s) 与控制字符", () => {
    expect(normalizeServerEndpoint("https://chat.example.com/")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com",
    });
    expect(
      normalizeServerEndpoint("http://192.168.1.20:3001/sub/?token=abc#hash"),
    ).toEqual({
      ok: true,
      endpoint: "http://192.168.1.20:3001/sub",
    });
    expect(normalizeServerEndpoint("")).toEqual({
      ok: false,
      message: "请输入 AIChat 服务端地址。",
    });
    expect(normalizeServerEndpoint("chat.example.com").ok).toBe(false);
    expect(normalizeServerEndpoint("https://chat.example.com/my chat/")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com/my%20chat",
    });
    expect(normalizeServerEndpoint("ftp://files.example.com")).toEqual({
      ok: false,
      message: "服务端地址只支持 http:// 或 https://。",
    });
    expect(normalizeServerEndpoint("https://user:secret@chat.example.com").ok).toBe(false);
    expect(normalizeServerEndpoint("https://chat\texample.com").ok).toBe(false);
    expect(normalizeServerEndpoint("https://chat.example.com\\sub").ok).toBe(false);
    expect(normalizeServerEndpoint("http:/chat.example.com").ok).toBe(false);
  });

  it("resolveEndpointDraft 使用所选协议解析裸域名、端口、IPv4/IPv6 与子路径", () => {
    expect(resolveEndpointDraft("https", "chat.example.com")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com",
    });
    expect(resolveEndpointDraft("https", "chat.example.com:8443")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com:8443",
    });
    expect(resolveEndpointDraft("http", "192.168.1.20:3001")).toEqual({
      ok: true,
      endpoint: "http://192.168.1.20:3001",
    });
    expect(resolveEndpointDraft("http", "localhost:3001")).toEqual({
      ok: true,
      endpoint: "http://localhost:3001",
    });
    expect(resolveEndpointDraft("http", "[::1]:3001/sub/")).toEqual({
      ok: true,
      endpoint: "http://[::1]:3001/sub",
    });
    expect(resolveEndpointDraft("https", "[2001:db8::1]")).toEqual({
      ok: true,
      endpoint: "https://[2001:db8::1]",
    });
    expect(resolveEndpointDraft("https", "chat.example.com/api/?a=1#frag")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com/api",
    });
  });

  it("resolveEndpointDraft 在显式协议与智能粘贴时正确切换或保持规范化", () => {
    expect(resolveEndpointDraft("https", "http://192.168.1.20:3001/")).toEqual({
      ok: true,
      endpoint: "http://192.168.1.20:3001",
    });
    expect(resolveEndpointDraft("http", "HTTPS://Chat.Example.com/")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com",
    });

    const pasted = extractProtocolFromInput("  http://192.168.1.20:3001/ ");
    expect(pasted).not.toBeNull();
    expect(resolveEndpointDraft(pasted!.protocol, pasted!.hostInput)).toEqual({
      ok: true,
      endpoint: "http://192.168.1.20:3001",
    });
  });

  it("resolveEndpointDraft 拒绝不支持的协议、空白字符、空值/纯斜杠及非法主机", () => {
    expect(resolveEndpointDraft("https", "ftp://files.example.com")).toEqual({
      ok: false,
      message: "服务端地址只支持 http:// 或 https://。",
    });
    expect(resolveEndpointDraft("https", "chat example.com").ok).toBe(false);
    expect(resolveEndpointDraft("https", "chat.example.com/a b")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com/a%20b",
    });
    expect(resolveEndpointDraft("https", "chat\texample.com").ok).toBe(false);
    expect(resolveEndpointDraft("https", "")).toEqual({
      ok: false,
      message: "请输入域名或服务器地址。",
    });
    expect(resolveEndpointDraft("https", "///")).toEqual({
      ok: false,
      message: "请输入域名或服务器地址。",
    });
    expect(resolveEndpointDraft("https", "https://").ok).toBe(false);
    expect(resolveEndpointDraft("https", "http:/chat.example.com").ok).toBe(false);
    expect(resolveEndpointDraft("https", "mailto:person@example.com").ok).toBe(false);
    expect(resolveEndpointDraft("https", "https://user:secret@chat.example.com").ok).toBe(false);
    expect(resolveEndpointDraft("https", "http:3001")).toEqual({
      ok: true,
      endpoint: "https://http:3001",
    });
    expect(resolveEndpointDraft("http", ":3001").ok).toBe(false);
    expect(resolveEndpointDraft("https", "chat.example.com:99999").ok).toBe(false);
  });

  it("buildHealthCheckUrl 与 checkServerHealth 通过探针或 fetch 返回正确健康状态", async () => {
    expect(buildHealthCheckUrl("https://chat.example.com/sub")).toBe(
      "https://chat.example.com/sub/api/settings/health",
    );

    const probeOk = vi.fn().mockResolvedValue({
      ok: true,
      endpoint: "https://chat.example.com",
      allowInsecure: false,
      branding: { brand_text: "Acme", brand_primary: "#0F766E" },
    });
    await expect(checkServerHealth("https://chat.example.com/", probeOk)).resolves.toEqual({
      ok: true,
      endpoint: "https://chat.example.com",
      allowInsecure: false,
      branding: { brand_text: "Acme", brand_primary: "#0F766E" },
    });
    expect(probeOk).toHaveBeenCalledWith("https://chat.example.com");

    const probeInsecure = vi.fn().mockResolvedValue({
      ok: false,
      kind: "insecure",
      message: "用户取消了不安全连接",
    });
    await expect(
      checkServerHealth("http://chat.example.com", probeInsecure, { allowInsecure: false }),
    ).resolves.toEqual({
      ok: false,
      kind: "insecure",
      message: "用户取消了不安全连接",
    });
    expect(probeInsecure).toHaveBeenCalledWith("http://chat.example.com", { allowInsecure: false });

    const probeThrows = vi.fn().mockRejectedValue(new Error("IPC disconnected"));
    await expect(checkServerHealth("https://chat.example.com", probeThrows)).resolves.toEqual({
      ok: false,
      message: "IPC disconnected",
    });

    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: true, data: { status: "healthy" } }), {
            status: 200,
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: true, data: { status: "unhealthy" } }), {
            status: 200,
          }),
        )
        .mockResolvedValueOnce(
          new Response(JSON.stringify({ success: false, error: "Database down" }), {
            status: 503,
          }),
        ),
    );

    await expect(checkServerHealth("https://chat.example.com")).resolves.toEqual({
      ok: true,
      endpoint: "https://chat.example.com",
    });
    await expect(checkServerHealth("https://chat.example.com")).resolves.toEqual({
      ok: false,
      message: "服务端响应无法确认健康状态。",
    });
    await expect(checkServerHealth("https://chat.example.com")).resolves.toEqual({
      ok: false,
      message: "Database down",
    });
  });
});
