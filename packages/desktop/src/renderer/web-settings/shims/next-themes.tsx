import { useSyncExternalStore } from "react";
import {
  changeDesktopThemeMode,
  getDesktopWebSettingsRuntime,
  subscribeDesktopThemeMode,
} from "../runtime-context";
import type { ThemeMode } from "../../../shared/types";

/**
 * `next-themes` 的桌面端实现：主题唯一事实源是桌面端偏好（`preferences.themeMode`），
 * 因此设置页里的「界面主题」三元组与标题栏主题按钮始终一致。
 */
function resolveResolvedTheme(theme: ThemeMode): "light" | "dark" {
  if (theme === "light" || theme === "dark") return theme;
  if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
    return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
  }
  return "light";
}

const readThemeMode = () => getDesktopWebSettingsRuntime().themeMode;
const readResolvedTheme = () => resolveResolvedTheme(getDesktopWebSettingsRuntime().themeMode);

export function useTheme() {
  const theme = useSyncExternalStore(subscribeDesktopThemeMode, readThemeMode, readThemeMode);
  const resolvedTheme = useSyncExternalStore(
    subscribeDesktopThemeMode,
    readResolvedTheme,
    readResolvedTheme,
  );

  const setTheme = (next: string) => {
    if (next === "light" || next === "dark" || next === "system") {
      changeDesktopThemeMode(next);
    }
  };

  return {
    theme,
    resolvedTheme,
    systemTheme: resolvedTheme,
    forcedTheme: undefined,
    themes: ["light", "dark", "system"],
    setTheme,
  };
}

export function ThemeProvider({ children }: { children?: unknown }) {
  return <>{children}</>;
}

export default ThemeProvider;
