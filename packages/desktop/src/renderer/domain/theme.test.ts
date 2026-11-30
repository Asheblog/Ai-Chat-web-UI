// @vitest-environment jsdom
import { describe, expect, it } from "vitest";

import {
  applyThemeToDocument,
  createTheme,
  DARK_THEME,
  LIGHT_THEME,
  resolveColorScheme,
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
});
