import { beforeEach, describe, expect, it, vi } from "vitest";

const PREFERENCES_KEY = "aichat.mobilePreferences.v1";

const asyncStorage = vi.hoisted(() => {
  const map = new Map<string, string>();
  return {
    map,
    getItem: vi.fn(async (key: string) => map.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => {
      map.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      map.delete(key);
    }),
  };
});

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: asyncStorage.getItem,
    setItem: asyncStorage.setItem,
    removeItem: asyncStorage.removeItem,
  },
}));

import {
  DEFAULT_MOBILE_PREFERENCES,
  loadMobilePreferences,
  saveMobilePreferences,
} from "./preferences-storage";

beforeEach(() => {
  asyncStorage.map.clear();
  vi.clearAllMocks();
});

describe("移动端本地偏好存储 (preferences-storage)", () => {
  it("DEFAULT_MOBILE_PREFERENCES 默认关闭思维链展开", () => {
    expect(DEFAULT_MOBILE_PREFERENCES.defaultCotExpanded).toBe(false);
  });

  it("存储为空时回退到默认值，defaultCotExpanded 为 false", async () => {
    const prefs = await loadMobilePreferences();
    expect(prefs).toEqual(DEFAULT_MOBILE_PREFERENCES);
    expect(prefs.defaultCotExpanded).toBe(false);
  });

  it("旧版存储缺少 defaultCotExpanded 时安全回退为 false", async () => {
    const legacy = {
      themeMode: "dark",
      syncServerBrand: false,
      hapticsEnabled: false,
      voiceLocale: "en-US",
      defaultReasoningEnabled: false,
      defaultReasoningEffort: "high",
      defaultWebSearchEnabled: true,
      defaultPythonToolEnabled: false,
      defaultDeepResearchEnabled: false,
      webSearchScope: "webpage",
    };
    asyncStorage.map.set(PREFERENCES_KEY, JSON.stringify(legacy));

    const prefs = await loadMobilePreferences();
    expect(prefs.themeMode).toBe("dark");
    expect(prefs.defaultReasoningEnabled).toBe(false);
    expect(prefs.defaultCotExpanded).toBe(false);
  });

  it("存储中的 defaultCotExpanded 为非布尔值时安全回退为 false", async () => {
    for (const badValue of ["true", 1, null, {}, []]) {
      asyncStorage.map.set(
        PREFERENCES_KEY,
        JSON.stringify({ ...DEFAULT_MOBILE_PREFERENCES, defaultCotExpanded: badValue }),
      );
      const prefs = await loadMobilePreferences();
      expect(prefs.defaultCotExpanded).toBe(false);
    }
  });

  it("存储中 defaultCotExpanded 为 true 时正确读取，saveMobilePreferences 可完整持久化", async () => {
    asyncStorage.map.set(
      PREFERENCES_KEY,
      JSON.stringify({ ...DEFAULT_MOBILE_PREFERENCES, defaultCotExpanded: true }),
    );
    const loaded = await loadMobilePreferences();
    expect(loaded.defaultCotExpanded).toBe(true);

    asyncStorage.map.clear();
    const updated = { ...DEFAULT_MOBILE_PREFERENCES, defaultCotExpanded: true };
    await saveMobilePreferences(updated);

    expect(asyncStorage.setItem).toHaveBeenCalledWith(PREFERENCES_KEY, JSON.stringify(updated));
    const reloaded = await loadMobilePreferences();
    expect(reloaded.defaultCotExpanded).toBe(true);
  });

  it("autoCheckUpdates 默认开启，旧版缺失或非法值安全回退为 true 并可持久化 false", async () => {
    const prefs = await loadMobilePreferences();
    expect(prefs.autoCheckUpdates).toBe(true);

    asyncStorage.map.set(
      PREFERENCES_KEY,
      JSON.stringify({ themeMode: "dark", autoCheckUpdates: "no" }),
    );
    expect((await loadMobilePreferences()).autoCheckUpdates).toBe(true);

    asyncStorage.map.set(
      PREFERENCES_KEY,
      JSON.stringify({ ...DEFAULT_MOBILE_PREFERENCES, autoCheckUpdates: false }),
    );
    expect((await loadMobilePreferences()).autoCheckUpdates).toBe(false);
  });
});
