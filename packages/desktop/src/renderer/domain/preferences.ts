import type { DesktopBridge } from "../../shared/ipc-contract";
import type { DesktopPreferences, ReasoningEffort, ThemeMode } from "../../shared/types";

export const DEFAULT_DESKTOP_PREFERENCES: DesktopPreferences = {
  themeMode: "system",
  syncServerBrand: true,
  defaultReasoningEnabled: true,
  defaultCotExpanded: false,
  defaultReasoningEffort: "unset",
  defaultWebSearchEnabled: false,
  defaultPythonToolEnabled: false,
  defaultDeepResearchEnabled: false,
  webSearchScope: "",
  sendKeyMode: "enter",
  desktopNotifications: true,
  closeToTray: true,
  autoCheckUpdates: true,
};

const VALID_THEME_MODES = new Set<ThemeMode>(["system", "light", "dark"]);
const VALID_EFFORTS = new Set<ReasoningEffort>(["low", "medium", "high", "max", "xhigh", "unset"]);

export function normalizeDesktopPreferences(
  raw: Partial<DesktopPreferences> | null | undefined,
): DesktopPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_DESKTOP_PREFERENCES };
  }
  return {
    themeMode: VALID_THEME_MODES.has(raw.themeMode as ThemeMode)
      ? (raw.themeMode as ThemeMode)
      : DEFAULT_DESKTOP_PREFERENCES.themeMode,
    syncServerBrand:
      typeof raw.syncServerBrand === "boolean"
        ? raw.syncServerBrand
        : DEFAULT_DESKTOP_PREFERENCES.syncServerBrand,
    defaultReasoningEnabled:
      typeof raw.defaultReasoningEnabled === "boolean"
        ? raw.defaultReasoningEnabled
        : DEFAULT_DESKTOP_PREFERENCES.defaultReasoningEnabled,
    defaultCotExpanded:
      typeof raw.defaultCotExpanded === "boolean"
        ? raw.defaultCotExpanded
        : DEFAULT_DESKTOP_PREFERENCES.defaultCotExpanded,
    defaultReasoningEffort: VALID_EFFORTS.has(raw.defaultReasoningEffort as ReasoningEffort)
      ? (raw.defaultReasoningEffort as ReasoningEffort)
      : DEFAULT_DESKTOP_PREFERENCES.defaultReasoningEffort,
    defaultWebSearchEnabled:
      typeof raw.defaultWebSearchEnabled === "boolean"
        ? raw.defaultWebSearchEnabled
        : DEFAULT_DESKTOP_PREFERENCES.defaultWebSearchEnabled,
    defaultPythonToolEnabled:
      typeof raw.defaultPythonToolEnabled === "boolean"
        ? raw.defaultPythonToolEnabled
        : DEFAULT_DESKTOP_PREFERENCES.defaultPythonToolEnabled,
    defaultDeepResearchEnabled:
      typeof raw.defaultDeepResearchEnabled === "boolean"
        ? raw.defaultDeepResearchEnabled
        : DEFAULT_DESKTOP_PREFERENCES.defaultDeepResearchEnabled,
    webSearchScope:
      typeof raw.webSearchScope === "string"
        ? raw.webSearchScope
        : DEFAULT_DESKTOP_PREFERENCES.webSearchScope,
    sendKeyMode: raw.sendKeyMode === "ctrl_enter" ? "ctrl_enter" : "enter",
    desktopNotifications:
      typeof raw.desktopNotifications === "boolean"
        ? raw.desktopNotifications
        : DEFAULT_DESKTOP_PREFERENCES.desktopNotifications,
    closeToTray:
      typeof raw.closeToTray === "boolean"
        ? raw.closeToTray
        : DEFAULT_DESKTOP_PREFERENCES.closeToTray,
    autoCheckUpdates:
      typeof raw.autoCheckUpdates === "boolean"
        ? raw.autoCheckUpdates
        : DEFAULT_DESKTOP_PREFERENCES.autoCheckUpdates,
  };
}

function getDefaultPreferencesBridge(): DesktopBridge["preferences"] | undefined {
  return typeof window !== "undefined" ? window.aichatDesktop?.preferences : undefined;
}

export async function loadDesktopPreferences(
  bridge: DesktopBridge["preferences"] | undefined = getDefaultPreferencesBridge(),
): Promise<DesktopPreferences> {
  if (!bridge) {
    return { ...DEFAULT_DESKTOP_PREFERENCES };
  }
  try {
    const prefs = await bridge.load();
    return normalizeDesktopPreferences(prefs);
  } catch {
    return { ...DEFAULT_DESKTOP_PREFERENCES };
  }
}

export async function saveDesktopPreferences(
  prefs: DesktopPreferences,
  bridge: DesktopBridge["preferences"] | undefined = getDefaultPreferencesBridge(),
): Promise<void> {
  if (!bridge) return;
  await bridge.save(normalizeDesktopPreferences(prefs));
}
