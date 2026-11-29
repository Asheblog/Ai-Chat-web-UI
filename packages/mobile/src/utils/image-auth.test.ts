import { describe, expect, it } from "vitest";

import { shouldAttachImageAuthHeader } from "./image-auth";

const server = "https://chat.example.test/proxy";

describe("图片请求的凭证作用域", () => {
  it.each([
    ["https://chat.example.test/proxy/chat-images/1.png", server],
    ["https://CHAT.example.test:443/chat-images/1.png", server],
    ["https://chat.example.test?image=1", server],
    ["http://192.0.2.1:3000/image.png", "http://192.0.2.1:3000"],
    ["http://[2001:db8::1]:3000/image.png", "http://[2001:db8::1]:3000/proxy"],
  ])("允许同源图片 %s 携带凭证", (uri, endpoint) => {
    expect(shouldAttachImageAuthHeader(uri, endpoint)).toBe(true);
  });

  it.each([
    "https://chat.example.test.extra.test/image.png",
    "http://chat.example.test/image.png",
    "https://chat.example.test:8443/image.png",
    "/chat-images/1.png",
    "data:image/png;base64,AA==",
    "file:///cache/image.png",
    "https://fixture@chat.example.test/image.png",
    "https://chat%2eexample.test/image.png",
    "https://chat.example.test\image.png",
  ])("不向未确认同源的图片 %s 发送凭证", (uri) => {
    expect(shouldAttachImageAuthHeader(uri, server)).toBe(false);
  });

  it("服务端没有路径前缀时也拒绝外部图片主机", () => {
    expect(shouldAttachImageAuthHeader(
      "https://chat.example.test.extra.test/image.png",
      "https://chat.example.test",
    )).toBe(false);
  });

  it("没有有效服务端地址时不发送凭证", () => {
    expect(shouldAttachImageAuthHeader(`${server}/image.png`, undefined)).toBe(false);
    expect(shouldAttachImageAuthHeader(`${server}/image.png`, "not-an-endpoint")).toBe(false);
  });
});
