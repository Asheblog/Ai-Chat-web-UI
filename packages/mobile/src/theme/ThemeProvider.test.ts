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

describe("ThemeProvider 品牌色设置", () => {
  it("关闭同步时仍缓存服务器的最新颜色，重新打开后才应用", () => {
    stateSlots.length = 0;
    currentColorScheme = "light";
    const props = { children: null, initialSyncBrand: false, initialBrandTheme: { brand_primary: "#FF0000" } };
    const initial = renderProvider(props).props.value;
    expect(initial.theme.primary).toBe(createTheme("light", null).primary);

    initial.applyBranding({ brand_primary: "#00AA55" });
    const updated = renderProvider(props).props.value;
    expect(updated.theme.primary).toBe(createTheme("light", null).primary);

    updated.setSyncServerBrand(true);
    const synced = renderProvider(props).props.value;
    expect(synced.theme.primary).toBe(createTheme("light", { brand_primary: "#00AA55" }).primary);

    synced.applyBranding(null);
    expect(renderProvider(props).props.value.theme.primary).toBe(createTheme("light", null).primary);
  });
});
