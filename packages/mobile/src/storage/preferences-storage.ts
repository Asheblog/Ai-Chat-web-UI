import AsyncStorage from "@react-native-async-storage/async-storage";

import type { MobilePreferences } from "../types/mobile";

const PREFERENCES_KEY = "aichat.mobilePreferences.v1";

export const DEFAULT_MOBILE_PREFERENCES: MobilePreferences = {
  themeMode: "system",
  syncServerBrand: true,
  hapticsEnabled: true,
  voiceLocale: "zh-CN",
  defaultReasoningEnabled: true,
  defaultCotExpanded: false,
  // "unset" 表示未显式选择强度：请求省略 reasoningEffort，由服务端沿用系统默认（ADR-0045）。
  defaultReasoningEffort: "unset",
  defaultWebSearchEnabled: false,
  defaultPythonToolEnabled: false,
  defaultDeepResearchEnabled: false,
  // 空串表示用户尚未显式选择搜索范围，调用方应按 stored || 系统 web_search_scope || "webpage" 解析。
  webSearchScope: "",
  autoCheckUpdates: true,
};

export async function loadMobilePreferences(): Promise<MobilePreferences> {
  try {
    const raw = await AsyncStorage.getItem(PREFERENCES_KEY);
    if (!raw) {
      return DEFAULT_MOBILE_PREFERENCES;
    }
    const parsed = JSON.parse(raw) as Partial<MobilePreferences>;
    return {
      ...DEFAULT_MOBILE_PREFERENCES,
      ...parsed,
      defaultCotExpanded:
        typeof parsed.defaultCotExpanded === "boolean"
          ? parsed.defaultCotExpanded
          : DEFAULT_MOBILE_PREFERENCES.defaultCotExpanded,
      autoCheckUpdates:
        typeof parsed.autoCheckUpdates === "boolean"
          ? parsed.autoCheckUpdates
          : DEFAULT_MOBILE_PREFERENCES.autoCheckUpdates,
    };
  } catch {
    return DEFAULT_MOBILE_PREFERENCES;
  }
}

export async function saveMobilePreferences(prefs: MobilePreferences): Promise<void> {
  await AsyncStorage.setItem(PREFERENCES_KEY, JSON.stringify(prefs));
}
