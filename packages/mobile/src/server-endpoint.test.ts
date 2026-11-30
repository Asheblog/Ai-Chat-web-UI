import { describe, expect, it } from "vitest";

import {
  composeServerEndpointInput,
  DEFAULT_ENDPOINT_PROTOCOL,
  extractProtocolFromInput,
  normalizeServerEndpoint,
  parseEndpointInput,
} from "./server-endpoint";

describe("server-endpoint 协议解析与归一化", () => {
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

  it("normalizeServerEndpoint 保持单参数调用的向后兼容性", () => {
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
    expect(normalizeServerEndpoint("ftp://files.example.com")).toEqual({
      ok: false,
      message: "服务端地址只支持 http:// 或 https://。",
    });
  });

  it("normalizeServerEndpoint 支持结合默认协议解析裸域名、端口、IPv4/IPv6 与子路径", () => {
    expect(normalizeServerEndpoint("chat.example.com", "https")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com",
    });
    expect(normalizeServerEndpoint("chat.example.com:8443", "https")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com:8443",
    });
    expect(normalizeServerEndpoint("192.168.1.20:3001", "http")).toEqual({
      ok: true,
      endpoint: "http://192.168.1.20:3001",
    });
    expect(normalizeServerEndpoint("localhost:3001", "http")).toEqual({
      ok: true,
      endpoint: "http://localhost:3001",
    });
    expect(normalizeServerEndpoint("[::1]:3001/sub/", "http")).toEqual({
      ok: true,
      endpoint: "http://[::1]:3001/sub",
    });
    expect(normalizeServerEndpoint("[2001:db8::1]", "https")).toEqual({
      ok: true,
      endpoint: "https://[2001:db8::1]",
    });
    expect(normalizeServerEndpoint("chat.example.com/api/?a=1#frag", "https")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com/api",
    });
  });

  it("normalizeServerEndpoint 在显式协议与智能粘贴时正确切换或保持规范化", () => {
    expect(normalizeServerEndpoint("http://192.168.1.20:3001/", "https")).toEqual({
      ok: true,
      endpoint: "http://192.168.1.20:3001",
    });
    expect(normalizeServerEndpoint("HTTPS://Chat.Example.com/", "http")).toEqual({
      ok: true,
      endpoint: "https://chat.example.com",
    });

    const pasted = extractProtocolFromInput("  http://192.168.1.20:3001/ ");
    expect(pasted).not.toBeNull();
    expect(normalizeServerEndpoint(pasted!.hostInput, pasted!.protocol)).toEqual({
      ok: true,
      endpoint: "http://192.168.1.20:3001",
    });
  });

  it("normalizeServerEndpoint 拒绝不支持的协议、空白字符、空值/纯斜杠及非法主机", () => {
    expect(normalizeServerEndpoint("ftp://files.example.com", "https")).toEqual({
      ok: false,
      message: "服务端地址只支持 http:// 或 https://。",
    });
    expect(normalizeServerEndpoint("chat example.com", "https").ok).toBe(false);
    expect(normalizeServerEndpoint("chat.example.com/a b", "https").ok).toBe(false);
    expect(normalizeServerEndpoint("chat\texample.com", "https").ok).toBe(false);
    expect(normalizeServerEndpoint("", "https")).toEqual({
      ok: false,
      message: "请输入域名或服务器地址。",
    });
    expect(normalizeServerEndpoint("///", "https")).toEqual({
      ok: false,
      message: "请输入域名或服务器地址。",
    });
    expect(normalizeServerEndpoint("https://", "https").ok).toBe(false);
    expect(normalizeServerEndpoint(":3001", "http").ok).toBe(false);
    expect(normalizeServerEndpoint("chat.example.com:99999", "https").ok).toBe(false);
  });
});
