// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  applyThemeToDocument,
  createTheme,
  DARK_THEME,
  hexToHslTriplet,
  LIGHT_THEME,
  resolveColorScheme,
  resolveWebSettingsCssVariables,
} from "./theme";

describe("Ink & Mist 桌面端主题 (theme)", () => {
  it("默认浅色与深色色板对齐 Ink & Mist", () => {
    const light = createTheme("light");
    const dark = createTheme("dark");

    expect(light).toEqual(LIGHT_THEME);
    expect(dark).toEqual(DARK_THEME);

    expect(light.background).toBe("#F6F6F2");
    expect(light.surface).toBe("#FFFFFF");
    expect(light.primary).toBe("#0F766E");
    expect(light.foreground).toBe("#14161A");
    expect(light.switchTrackOff).toBe("#C9CBC3");
    expect(light.switchThumb).toBe("#FFFFFF");

    expect(dark.background).toBe("#0D0F0B");
    expect(dark.surface).toBe("#131610");
    expect(dark.primary).toBe("#36D3C4");
    expect(dark.foreground).toBe("#ECEEE7");
    expect(dark.tertiaryForeground).toBe("#9BA095");
    expect(dark.borderStrong).toBe("#434C3B");
    expect(dark.switchTrackOff).toBe("#3E4638");
    expect(dark.switchThumb).toBe("#FFFFFF");
  });

  it("浅色同步全部品牌色，深色保留墨绿夜底只同步主信号色", () => {
    const brand = {
      brand_primary: "#7c3aed",
      brand_primary_foreground: "#ffffff",
      brand_background: "#fefefe",
      brand_surface: "#fafafa",
      brand_foreground: "#111111",
      brand_muted_foreground: "#444444",
    };

    const light = createTheme("light", brand);
    const dark = createTheme("dark", brand);

    expect(light.primary).toBe("#7C3AED");
    expect(light.primaryForeground).toBe("#FFFFFF");
    expect(light.background).toBe("#FEFEFE");
    expect(light.surface).toBe("#FAFAFA");
    expect(light.inputBackground).toBe("#FAFAFA");
    expect(light.foreground).toBe("#111111");
    expect(light.mutedForeground).toBe("#444444");

    expect(dark.primary).toBe("#7C3AED");
    expect(dark.background).toBe("#0D0F0B");
    expect(dark.surface).toBe("#131610");
    expect(dark.foreground).toBe("#ECEEE7");
  });

  it("resolveColorScheme 正确处理 system/light/dark", () => {
    expect(resolveColorScheme("system", "dark")).toBe("dark");
    expect(resolveColorScheme("system", "light")).toBe("light");
    expect(resolveColorScheme("system", null)).toBe("light");
    expect(resolveColorScheme("light", "dark")).toBe("light");
    expect(resolveColorScheme("dark", "light")).toBe("dark");
  });

  it("applyThemeToDocument 正确写入 CSS 变量、dark 类名与 colorScheme", () => {
    const dark = createTheme("dark", { brand_primary: "#2563eb" });
    applyThemeToDocument(dark, document);

    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(document.documentElement.style.colorScheme).toBe("dark");
    expect(document.documentElement.style.getPropertyValue("--bg")).toBe("#0D0F0B");
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#2563EB");

    const light = createTheme("light");
    applyThemeToDocument(light, document);
    expect(document.documentElement.classList.contains("dark")).toBe(false);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(document.documentElement.style.colorScheme).toBe("light");
    expect(document.documentElement.style.getPropertyValue("--bg")).toBe("#F6F6F2");
    expect(document.documentElement.style.getPropertyValue("--primary")).toBe("#0F766E");
  });

  it("hexToHslTriplet 输出 Web 可用的 HSL 三元组，非法输入返回 null", () => {
    expect(hexToHslTriplet("#0F766E")).toMatch(/^\d+(\.\d+)? \d+(\.\d+)?% \d+(\.\d+)?%$/);
    expect(hexToHslTriplet("#FFFFFF")).toBe("0 0% 100%");
    expect(hexToHslTriplet("#FFFFFF")).not.toContain("#");
    expect(hexToHslTriplet("not-a-color")).toBeNull();
  });

  it("applyThemeToDocument 同时写入桌面 hex 变量与 Web 设置所需的 HSL / --ws-* 变量", () => {
    const dark = createTheme("dark", { brand_primary: "#2563eb" });
    applyThemeToDocument(dark, document);
    const root = document.documentElement;

    // 桌面聊天界面的 hex 变量保持不变
    expect(root.style.getPropertyValue("--bg")).toBe("#0D0F0B");
    expect(root.style.getPropertyValue("--primary")).toBe("#2563EB");
    expect(root.style.getPropertyValue("--border")).toBe(dark.border);

    // Web 设置界面的 HSL 变量：不能是 hex，否则 hsl(var(--x)) 会失效
    expect(root.style.getPropertyValue("--background")).not.toContain("#");
    expect(root.style.getPropertyValue("--foreground")).not.toContain("#");
    expect(root.style.getPropertyValue("--ws-border")).not.toContain("#");
    expect(root.style.getPropertyValue("--ws-primary")).toBe(hexToHslTriplet("#2563EB"));
    expect(root.style.getPropertyValue("--ws-surface")).toBe(hexToHslTriplet(dark.surface));
    // 设置页内部以 var(--signal) 间接引用信号色
    expect(root.style.getPropertyValue("--signal")).toBe("var(--ws-primary)");

    const light = createTheme("light");
    applyThemeToDocument(light, document);
    expect(root.style.getPropertyValue("--bg")).toBe("#F6F6F2");
    expect(root.style.getPropertyValue("--ws-surface")).toBe(hexToHslTriplet("#FFFFFF"));
    expect(root.style.getPropertyValue("--ws-primary")).toBe(hexToHslTriplet("#0F766E"));

    // 变量清单必须覆盖全部 12 个重名冲突项，避免遗漏导致设置页配色错乱
    const names = new Set(resolveWebSettingsCssVariables(light).map(([name]) => name));
    for (const name of [
      "--ws-surface",
      "--ws-surface-subtle",
      "--ws-surface-hover",
      "--ws-border",
      "--ws-border-strong",
      "--ws-primary",
      "--ws-signal-text",
      "--ws-user-bubble",
      "--ws-code-bg",
      "--ws-code-header",
      "--ws-success",
      "--ws-warning",
    ]) {
      expect(names.has(name)).toBe(true);
    }
    // 不能写入与桌面 hex 重名的原名，否则会覆盖聊天界面配色
    expect(names.has("--surface")).toBe(false);
    expect(names.has("--border")).toBe(false);
    expect(names.has("--primary")).toBe(false);
  });
});
