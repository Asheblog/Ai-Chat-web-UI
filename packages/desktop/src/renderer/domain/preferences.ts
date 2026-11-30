import type { DesktopPreferences } from "../../shared/types";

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
};

export function normalizeDesktopPreferences(
  raw: Partial<DesktopPreferences> | null | undefined,
): DesktopPreferences {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_DESKTOP_PREFERENCES };
  }
  return {
    ...DEFAULT_DESKTOP_PREFERENCES,
    ...raw,
    defaultCotExpanded:
      typeof raw.defaultCotExpanded === "boolean"
        ? raw.defaultCotExpanded
        : DEFAULT_DESKTOP_PREFERENCES.defaultCotExpanded,
    sendKeyMode: raw.sendKeyMode === "ctrl_enter" ? "ctrl_enter" : "enter",
    desktopNotifications:
      typeof raw.desktopNotifications === "boolean"
        ? raw.desktopNotifications
        : DEFAULT_DESKTOP_PREFERENCES.desktopNotifications,
  };
}

export async function loadDesktopPreferences(): Promise<DesktopPreferences> {
  const bridge = typeof window !== "undefined" ? window.aichatDesktop?.preferences : undefined;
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

export async function saveDesktopPreferences(prefs: DesktopPreferences): Promise<void> {
  const bridge = typeof window !== "undefined" ? window.aichatDesktop?.preferences : undefined;
  if (!bridge) return;
  await bridge.save(normalizeDesktopPreferences(prefs));
}
