import { describe, expect, it } from "vitest";

import {
  DEFAULT_BRAND_NAME,
  DEFAULT_DESKTOP_APP_NAME,
  formatAssistantName,
  formatAuthTitle,
  formatComposerPlaceholder,
  formatEndpointBadge,
  formatEndpointTitle,
  formatWelcomeTitle,
  hasCustomBrandName,
  normalizeBrandName,
  resolveBrandName,
} from "./branding";

describe("桌面端品牌名称归一化与文案格式化", () => {
  it("normalizeBrandName 对空值、空白与前后空格行为正确", () => {
    expect(normalizeBrandName()).toBeNull();
    expect(normalizeBrandName(null)).toBeNull();
    expect(normalizeBrandName("")).toBeNull();
    expect(normalizeBrandName("   \t\n ")).toBeNull();
    expect(normalizeBrandName("  星云智聊  ")).toBe("星云智聊");
  });

  it("resolveBrandName 在未设置或空白时回退为 AIChat", () => {
    expect(DEFAULT_BRAND_NAME).toBe("AIChat");
    expect(DEFAULT_DESKTOP_APP_NAME).toBe("AIChat Desktop");
    expect(resolveBrandName(null)).toBe("AIChat");
    expect(resolveBrandName("")).toBe("AIChat");
    expect(resolveBrandName("   ")).toBe("AIChat");
    expect(resolveBrandName("  MyCorp AI  ")).toBe("MyCorp AI");
  });

  it("hasCustomBrandName 忽略大小写识别默认品牌名 aichat", () => {
    expect(hasCustomBrandName(null)).toBe(false);
    expect(hasCustomBrandName("")).toBe(false);
    expect(hasCustomBrandName("   ")).toBe(false);
    expect(hasCustomBrandName("AIChat")).toBe(false);
    expect(hasCustomBrandName("aichat")).toBe(false);
    expect(hasCustomBrandName("  AiChAt  ")).toBe(false);
    expect(hasCustomBrandName("星云智聊")).toBe(true);
    expect(hasCustomBrandName("  Acme Chat  ")).toBe(true);
  });

  it("各界面文案格式化在默认与自定义品牌下均符合预期", () => {
    expect(formatComposerPlaceholder(null)).toBe("给 AIChat 发消息…");
    expect(formatComposerPlaceholder("  aichat  ")).toBe("给 aichat 发消息…");
    expect(formatComposerPlaceholder("  星云智聊 ")).toBe("给 星云智聊 发消息…");

    expect(formatAssistantName(null)).toBe("AIChat 助手");
    expect(formatAssistantName("星云智聊")).toBe("星云智聊 助手");

    expect(formatWelcomeTitle(null)).toBe("欢迎使用 AIChat Desktop");
    expect(formatWelcomeTitle("  ")).toBe("欢迎使用 AIChat Desktop");
    expect(formatWelcomeTitle("AIChat")).toBe("欢迎使用 AIChat Desktop");
    expect(formatWelcomeTitle("星云智聊")).toBe("欢迎使用 星云智聊");

    expect(formatAuthTitle("login", null)).toBe("登录到工作区");
    expect(formatAuthTitle("login", "aichat")).toBe("登录到工作区");
    expect(formatAuthTitle("login", "  星云智聊  ")).toBe("登录到 星云智聊");
    expect(formatAuthTitle("register", "星云智聊")).toBe("创建新账号");
    expect(formatAuthTitle("register", null)).toBe("创建新账号");

    expect(formatEndpointBadge(null)).toBe("AIChat Desktop");
    expect(formatEndpointBadge("aichat")).toBe("AIChat Desktop");
    expect(formatEndpointBadge("  星云智聊  ")).toBe("星云智聊");

    expect(formatEndpointTitle(null)).toBe("连接你的 AIChat 服务端");
    expect(formatEndpointTitle("AICHAT")).toBe("连接你的 AIChat 服务端");
    expect(formatEndpointTitle("  星云智聊  ")).toBe("连接你的 星云智聊 服务端");
  });
});
