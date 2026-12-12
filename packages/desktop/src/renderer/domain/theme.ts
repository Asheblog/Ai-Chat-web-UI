import { normalizeBrandHex, type BrandThemeColors } from "@aichat/shared";
import type { ResolvedColorScheme, ThemeMode } from "../../shared/types";

export type { ResolvedColorScheme, ThemeMode };

export const spacing = {
  xs: 4,
  sm: 8,
  md: 12,
  lg: 16,
  xl: 24,
  "2xl": 32,
} as const;

export const radii = {
  sm: 8,
  md: 12,
  lg: 16,
  xl: 20,
  pill: 999,
} as const;

export type DesktopTheme = {
  scheme: ResolvedColorScheme;
  background: string;
  backgroundAlt: string;
  surface: string;
  surfaceSubtle: string;
  surfaceHover: string;
  foreground: string;
  mutedForeground: string;
  tertiaryForeground: string;
  border: string;
  borderStrong: string;
  primary: string;
  primaryPressed: string;
  primaryForeground: string;
  primarySurface: string;
  signalText: string;
  userBubble: string;
  codeBackground: string;
  codeHeader: string;
  inputBackground: string;
  avatarBackground: string;
  switchTrackOff: string;
  switchThumb: string;
  danger: string;
  dangerSurface: string;
  success: string;
  successSurface: string;
  warning: string;
  warningSurface: string;
  scrim: string;
};

export const LIGHT_THEME: DesktopTheme = {
  scheme: "light",
  background: "#F6F6F2",
  backgroundAlt: "#F0F0EC",
  surface: "#FFFFFF",
  surfaceSubtle: "#F0F0EC",
  surfaceHover: "#EAEAE4",
  foreground: "#14161A",
  mutedForeground: "#41464E",
  tertiaryForeground: "#6A6E72",
  border: "#E6E6DF",
  borderStrong: "#D8D8CE",
  primary: "#0F766E",
  primaryPressed: "#0B5F58",
  primaryForeground: "#FFFFFF",
  primarySurface: "#E7F4F1",
  signalText: "#0B5B55",
  userBubble: "#F0F0EC",
  codeBackground: "#F3F3EE",
  codeHeader: "#EAEAE3",
  inputBackground: "#FFFFFF",
  avatarBackground: "#E7F4F1",
  switchTrackOff: "#C9CBC3",
  switchThumb: "#FFFFFF",
  danger: "#BF3B2C",
  dangerSurface: "#FDF2F1",
  success: "#15803D",
  successSurface: "#ECFDF3",
  warning: "#A16207",
  warningSurface: "#FEF9EC",
  scrim: "rgba(15, 20, 18, 0.42)",
};

export const DARK_THEME: DesktopTheme = {
  scheme: "dark",
  background: "#0D0F0B",
  backgroundAlt: "#131610",
  surface: "#131610",
  surfaceSubtle: "#1A1E16",
  surfaceHover: "#22271D",
  foreground: "#ECEEE7",
  mutedForeground: "#B3B8AC",
  tertiaryForeground: "#9BA095",
  border: "#2C3326",
  borderStrong: "#434C3B",
  primary: "#36D3C4",
  primaryPressed: "#2AC0B2",
  primaryForeground: "#0D0F0B",
  primarySurface: "#16302D",
  signalText: "#62E3D7",
  userBubble: "#22271D",
  codeBackground: "#171B13",
  codeHeader: "#1F241A",
  inputBackground: "#131610",
  avatarBackground: "#16302D",
  switchTrackOff: "#3E4638",
  switchThumb: "#FFFFFF",
  danger: "#E06B5E",
  dangerSurface: "#321614",
  success: "#69CE8D",
  successSurface: "#122B1B",
  warning: "#D9A04A",
  warningSurface: "#2E2211",
  scrim: "rgba(0, 0, 0, 0.64)",
};

export function resolveColorScheme(
  mode: ThemeMode,
  systemScheme: ResolvedColorScheme | null | undefined,
): ResolvedColorScheme {
  if (mode === "light" || mode === "dark") {
    return mode;
  }
  return systemScheme === "dark" ? "dark" : "light";
}

function darkenHex(hex: string, amount = 0.16): string {
  const normalized = normalizeBrandHex(hex);
  if (!normalized) return hex;
  const r = Math.max(0, Math.round(Number.parseInt(normalized.slice(1, 3), 16) * (1 - amount)));
  const g = Math.max(0, Math.round(Number.parseInt(normalized.slice(3, 5), 16) * (1 - amount)));
  const b = Math.max(0, Math.round(Number.parseInt(normalized.slice(5, 7), 16) * (1 - amount)));
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`.toUpperCase();
}

function mixWithHex(hex: string, targetHex: string, ratio: number): string {
  const a = normalizeBrandHex(hex);
  const b = normalizeBrandHex(targetHex);
  if (!a || !b) return hex;
  const parse = (c: string) => [
    Number.parseInt(c.slice(1, 3), 16),
    Number.parseInt(c.slice(3, 5), 16),
    Number.parseInt(c.slice(5, 7), 16),
  ];
  const [ar, ag, ab] = parse(a);
  const [br, bg, bb] = parse(b);
  const mix = (x: number, y: number) => Math.round(x * (1 - ratio) + y * ratio);
  return `#${mix(ar, br).toString(16).padStart(2, "0")}${mix(ag, bg).toString(16).padStart(2, "0")}${mix(ab, bb).toString(16).padStart(2, "0")}`.toUpperCase();
}

export function createTheme(
  colorScheme: ResolvedColorScheme | null | undefined,
  brandColors?: BrandThemeColors | null,
): DesktopTheme {
  const isDark = colorScheme === "dark";
  const base: DesktopTheme = isDark ? { ...DARK_THEME } : { ...LIGHT_THEME };

  if (!brandColors) {
    return base;
  }

  const primary = normalizeBrandHex(brandColors.brand_primary);
  if (primary) {
    base.primary = primary;
    base.primaryPressed = darkenHex(primary, 0.15);
    base.primarySurface = isDark
      ? mixWithHex(primary, "#0D0F0B", 0.82)
      : mixWithHex(primary, "#FFFFFF", 0.88);
    base.avatarBackground = base.primarySurface;
    base.signalText = isDark ? mixWithHex(primary, "#FFFFFF", 0.25) : darkenHex(primary, 0.18);
  }

  const primaryFg = normalizeBrandHex(brandColors.brand_primary_foreground);
  if (primaryFg) {
    base.primaryForeground = primaryFg;
  }

  if (!isDark) {
    const bg = normalizeBrandHex(brandColors.brand_background);
    const surface = normalizeBrandHex(brandColors.brand_surface);
    const fg = normalizeBrandHex(brandColors.brand_foreground);
    const mutedFg = normalizeBrandHex(brandColors.brand_muted_foreground);
    if (bg) base.background = bg;
    if (surface) {
      base.surface = surface;
      base.inputBackground = surface;
    }
    if (fg) base.foreground = fg;
    if (mutedFg) base.mutedForeground = mutedFg;
  }

  return base;
}

const THEME_CSS_VAR_ENTRIES: ReadonlyArray<[keyof Omit<DesktopTheme, "scheme">, string]> = [
  ["background", "--bg"],
  ["backgroundAlt", "--bg-alt"],
  ["surface", "--surface"],
  ["surfaceSubtle", "--surface-subtle"],
  ["surfaceHover", "--surface-hover"],
  ["foreground", "--fg"],
  ["mutedForeground", "--muted-fg"],
  ["tertiaryForeground", "--tertiary-fg"],
  ["border", "--border"],
  ["borderStrong", "--border-strong"],
  ["primary", "--primary"],
  ["primaryPressed", "--primary-pressed"],
  ["primaryForeground", "--primary-fg"],
  ["primarySurface", "--primary-surface"],
  ["signalText", "--signal-text"],
  ["userBubble", "--user-bubble"],
  ["codeBackground", "--code-bg"],
  ["codeHeader", "--code-header"],
  ["inputBackground", "--input-bg"],
  ["avatarBackground", "--avatar-bg"],
  ["switchTrackOff", "--switch-track-off"],
  ["switchThumb", "--switch-thumb"],
  ["danger", "--danger"],
  ["dangerSurface", "--danger-surface"],
  ["success", "--success"],
  ["successSurface", "--success-surface"],
  ["warning", "--warning"],
  ["warningSurface", "--warning-surface"],
  ["scrim", "--scrim"],
];

/** 把十六进制颜色转成 Tailwind 期望的 `H S% L%` 三元组（不带 hsl() 包裹）。 */
export function hexToHslTriplet(hex: string): string | null {
  const normalized = normalizeBrandHex(hex);
  if (!normalized) return null;
  const r = Number.parseInt(normalized.slice(1, 3), 16) / 255;
  const g = Number.parseInt(normalized.slice(3, 5), 16) / 255;
  const b = Number.parseInt(normalized.slice(5, 7), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const delta = max - min;
  const lightness = (max + min) / 2;

  let hue = 0;
  if (delta !== 0) {
    if (max === r) hue = ((g - b) / delta) % 6;
    else if (max === g) hue = (b - r) / delta + 2;
    else hue = (r - g) / delta + 4;
    hue *= 60;
    if (hue < 0) hue += 360;
  }

  let saturation = 0;
  if (delta !== 0) {
    saturation = delta / (1 - Math.abs(2 * lightness - 1));
  }

  const h = Math.round(hue * 10) / 10;
  const s = Math.round(saturation * 1000) / 10;
  const l = Math.round(lightness * 1000) / 10;
  return `${h} ${s}% ${l}%`;
}

function hslOf(hex: string, fallback: string): string {
  return hexToHslTriplet(hex) ?? fallback;
}

/**
 * 复用 Web 完整设置界面所需的 HSL 变量。
 *
 * 桌面 `tokens.css` 已把 `--surface` / `--border` / `--primary` 等 12 个名字占成 hex，
 * 这里统一改用 `--ws-*` 命名，再由 `.web-settings-root` 作用域内映射回原名，
 * 避免修改既有聊天界面样式，也避免 `hsl(#RRGGBB)` 这种非法值。
 */
export function resolveWebSettingsCssVariables(
  theme: DesktopTheme,
): ReadonlyArray<[string, string]> {
  return [
    // 非冲突变量：与 Web `globals.css` 同义，直接写入 HSL 三元组。
    ["--background", hslOf(theme.background, "60 16% 96%")],
    ["--background-alt", hslOf(theme.backgroundAlt, "60 13% 94%")],
    ["--foreground", hslOf(theme.foreground, "220 13% 9%")],
    ["--card", hslOf(theme.surface, "0 0% 100%")],
    ["--card-foreground", hslOf(theme.foreground, "220 13% 9%")],
    ["--popover", hslOf(theme.surface, "0 0% 100%")],
    ["--popover-foreground", hslOf(theme.foreground, "220 13% 9%")],
    ["--primary-foreground", hslOf(theme.primaryForeground, "0 0% 100%")],
    ["--secondary", hslOf(theme.surfaceSubtle, "60 13% 94%")],
    ["--secondary-foreground", hslOf(theme.foreground, "220 13% 9%")],
    ["--muted", hslOf(theme.surfaceSubtle, "60 13% 94%")],
    ["--muted-foreground", hslOf(theme.mutedForeground, "212 9% 28%")],
    ["--accent", hslOf(theme.primarySurface, "169 20% 95%")],
    ["--accent-foreground", hslOf(theme.foreground, "220 13% 9%")],
    ["--destructive", hslOf(theme.danger, "6 63% 46%")],
    ["--destructive-foreground", hslOf(theme.primaryForeground, "0 0% 100%")],
    ["--input", hslOf(theme.border, "60 11% 89%")],
    ["--ring", hslOf(theme.primary, "175 77% 26%")],
    ["--signal-soft", hslOf(theme.primarySurface, "169 30% 93%")],
    ["--ink-tertiary", hslOf(theme.tertiaryForeground, "210 3% 43%")],
    // 与桌面既有 hex 变量重名的 12 个名字：加 `--ws-` 前缀隔离。
    ["--ws-surface", hslOf(theme.surface, "0 0% 100%")],
    ["--ws-surface-subtle", hslOf(theme.surfaceSubtle, "60 13% 94%")],
    ["--ws-surface-hover", hslOf(theme.surfaceHover, "60 12% 92%")],
    ["--ws-border", hslOf(theme.border, "60 11% 89%")],
    ["--ws-border-strong", hslOf(theme.borderStrong, "60 8% 84%")],
    ["--ws-primary", hslOf(theme.primary, "175 77% 26%")],
    ["--ws-signal-text", hslOf(theme.signalText, "176 79% 20%")],
    ["--ws-user-bubble", hslOf(theme.userBubble, "60 15% 94%")],
    ["--ws-code-bg", hslOf(theme.codeBackground, "60 17% 95%")],
    ["--ws-code-header", hslOf(theme.codeHeader, "60 13% 94%")],
    ["--ws-success", hslOf(theme.success, "142 72% 29%")],
    ["--ws-warning", hslOf(theme.warning, "35 92% 33%")],
    // 设置页内部以 `var(--signal)` 引用信号色；这里只作为间接变量，不影响桌面原有 `--primary`。
    ["--signal", "var(--ws-primary)"],
  ];
}

export function applyThemeToDocument(
  theme: DesktopTheme,
  doc: Document | undefined = typeof document !== "undefined" ? document : undefined,
): void {
  if (!doc) return;
  const root = doc.documentElement;
  root.classList.toggle("dark", theme.scheme === "dark");
  root.dataset.theme = theme.scheme;
  root.style.colorScheme = theme.scheme;
  for (const [key, cssVar] of THEME_CSS_VAR_ENTRIES) {
    root.style.setProperty(cssVar, theme[key]);
  }
  for (const [cssVar, value] of resolveWebSettingsCssVariables(theme)) {
    root.style.setProperty(cssVar, value);
  }
}
