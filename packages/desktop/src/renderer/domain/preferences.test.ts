import { describe, expect, it, vi } from "vitest";

import type { DesktopPreferences } from "../../shared/types";
import {
  DEFAULT_DESKTOP_PREFERENCES,
  loadDesktopPreferences,
  normalizeDesktopPreferences,
  saveDesktopPreferences,
} from "./preferences";

describe("桌面端偏好存储与归一化 (preferences)", () => {
  it("DEFAULT_DESKTOP_PREFERENCES 默认关闭思维链展开且使用 enter 发送", () => {
    expect(DEFAULT_DESKTOP_PREFERENCES.defaultCotExpanded).toBe(false);
    expect(DEFAULT_DESKTOP_PREFERENCES.sendKeyMode).toBe("enter");
    expect(DEFAULT_DESKTOP_PREFERENCES.desktopNotifications).toBe(true);
    expect(DEFAULT_DESKTOP_PREFERENCES.closeToTray).toBe(true);
  });

  it("旧版/损坏偏好配置缺字段或类型非法时安全回退到默认值", () => {
    expect(normalizeDesktopPreferences(null)).toEqual(DEFAULT_DESKTOP_PREFERENCES);
    expect(normalizeDesktopPreferences([] as unknown as Partial<DesktopPreferences>)).toEqual(
      DEFAULT_DESKTOP_PREFERENCES,
    );

    const normalized = normalizeDesktopPreferences({
      themeMode: "invalid" as unknown as DesktopPreferences["themeMode"],
      syncServerBrand: "no" as unknown as boolean,
      defaultReasoningEnabled: 1 as unknown as boolean,
      defaultCotExpanded: "true" as unknown as boolean,
      defaultReasoningEffort: "ultra" as unknown as DesktopPreferences["defaultReasoningEffort"],
      defaultWebSearchEnabled: null as unknown as boolean,
      defaultPythonToolEnabled: true,
      defaultDeepResearchEnabled: false,
      webSearchScope: 123 as unknown as string,
      sendKeyMode: "shift_enter" as unknown as DesktopPreferences["sendKeyMode"],
      desktopNotifications: "yes" as unknown as boolean,
      closeToTray: "maybe" as unknown as boolean,
    });

    expect(normalized).toEqual({
      ...DEFAULT_DESKTOP_PREFERENCES,
      defaultPythonToolEnabled: true,
    });
  });

  it("closeToTray 缺失或类型非法时回退为 true，并支持持久化 false", async () => {
    expect(normalizeDesktopPreferences({}).closeToTray).toBe(true);
    expect(
      normalizeDesktopPreferences({ closeToTray: 0 as unknown as boolean }).closeToTray,
    ).toBe(true);
    expect(normalizeDesktopPreferences({ closeToTray: false }).closeToTray).toBe(false);

    let saved: DesktopPreferences | null = null;
    const bridge = {
      load: vi.fn(async () => ({ ...DEFAULT_DESKTOP_PREFERENCES, closeToTray: false })),
      save: vi.fn(async (prefs: DesktopPreferences) => {
        saved = prefs;
      }),
    };

    await expect(loadDesktopPreferences(bridge)).resolves.toMatchObject({ closeToTray: false });

    await saveDesktopPreferences({ ...DEFAULT_DESKTOP_PREFERENCES, closeToTray: false }, bridge);
    expect(saved).toEqual({ ...DEFAULT_DESKTOP_PREFERENCES, closeToTray: false });
  });

  it("支持加载与持久化桌面偏好，桥接异常时安全回退", async () => {
    let saved: DesktopPreferences | null = null;
    const bridge = {
      load: vi.fn(async () => ({ ...DEFAULT_DESKTOP_PREFERENCES, defaultCotExpanded: true, sendKeyMode: "ctrl_enter" as const })),
      save: vi.fn(async (prefs: DesktopPreferences) => {
        saved = prefs;
      }),
    };

    const loaded = await loadDesktopPreferences(bridge);
    expect(loaded.defaultCotExpanded).toBe(true);
    expect(loaded.sendKeyMode).toBe("ctrl_enter");

    await saveDesktopPreferences({ ...DEFAULT_DESKTOP_PREFERENCES, desktopNotifications: false }, bridge);
    expect(saved).toEqual({ ...DEFAULT_DESKTOP_PREFERENCES, desktopNotifications: false });

    const failingBridge = {
      load: vi.fn(async () => {
        throw new Error("disk error");
      }),
      save: vi.fn(async () => undefined),
    };
    await expect(loadDesktopPreferences(failingBridge)).resolves.toEqual(
      DEFAULT_DESKTOP_PREFERENCES,
    );
  });
});
