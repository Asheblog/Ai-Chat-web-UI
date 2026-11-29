import { describe, expect, it, vi } from "vitest";

const stateSlots: Array<{ value: unknown }> = [];
let hookIndex = 0;
let currentColorScheme: "light" | "dark" = "light";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const idx = hookIndex++;
      if (!stateSlots[idx]) {
        stateSlots[idx] = {
          value: typeof initial === "function" ? (initial as () => T)() : initial,
        };
      }
      const setState = (updater: T | ((prev: T) => T)) => {
        const prev = stateSlots[idx].value as T;
        stateSlots[idx].value =
          typeof updater === "function" ? (updater as (p: T) => T)(prev) : updater;
      };
      return [stateSlots[idx].value as T, setState];
    },
    useMemo: <T>(factory: () => T) => factory(),
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  };
});

vi.mock("react-native", () => ({
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  useColorScheme: () => currentColorScheme,
}));

import { ThemeProvider } from "./ThemeProvider";
import { createTheme } from "./tokens";

function renderProvider(props: Parameters<typeof ThemeProvider>[0]) {
  hookIndex = 0;
  return ThemeProvider(props);
}

describe("ThemeProvider 品牌名称与品牌色独立控制", () => {
  it("关闭 syncServerBrand 仅停用品牌色覆写，brandText 与 brandName 仍保持激活", () => {
    stateSlots.length = 0;
    currentColorScheme = "light";

    const firstRender = renderProvider({
      children: null,
      initialSyncBrand: false,
      initialBrandText: "  星云智聊  ",
      initialBrandTheme: { brand_primary: "#FF0000" },
    });

    const firstValue = firstRender.props.value;
    expect(firstValue.syncServerBrand).toBe(false);
    expect(firstValue.brandText).toBe("星云智聊");
    expect(firstValue.brandName).toBe("星云智聊");
    expect(firstValue.theme.primary).toBe(createTheme("light", null).primary);

    // applyBranding 更新品牌名与品牌色；syncServerBrand=false 时仅品牌名生效
    firstValue.applyBranding({
      brand_text: "  新品牌  ",
      brand_primary: "#00AA55",
    });

    const secondRender = renderProvider({
      children: null,
      initialSyncBrand: false,
    });
    const secondValue = secondRender.props.value;
    expect(secondValue.brandText).toBe("新品牌");
    expect(secondValue.brandName).toBe("新品牌");
    expect(secondValue.theme.primary).toBe(createTheme("light", null).primary);

    // 清空 branding 时重置 brandText 与 brandTheme，brandName 回退到 AIChat
    secondValue.applyBranding(null);
    const thirdRender = renderProvider({
      children: null,
      initialSyncBrand: false,
    });
    const thirdValue = thirdRender.props.value;
    expect(thirdValue.brandText).toBeNull();
    expect(thirdValue.brandName).toBe("AIChat");
    expect(thirdValue.brandTheme).toBeNull();
  });
});
