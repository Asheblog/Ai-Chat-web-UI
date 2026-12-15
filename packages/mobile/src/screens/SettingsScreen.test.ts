import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

let mockPlatformOS = "android";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useReducer: <S, A>(_reducer: (state: S, action: A) => S, initialArg: S) => [
      initialArg,
      vi.fn(),
    ],
    useRef: <T>(initial: T) => ({ current: initial }),
    useState: <T>(initial: T | (() => T)) => [
      typeof initial === "function" ? (initial as () => T)() : initial,
      vi.fn(),
    ],
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useEffect: vi.fn(),
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Alert: { alert: vi.fn() },
  Keyboard: { dismiss: vi.fn() },
  KeyboardAvoidingView: () => null,
  Modal: () => null,
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
  },
  Pressable: () => null,
  ScrollView: () => null,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: () => null,
  TextInput: () => null,
  View: () => null,
  useColorScheme: () => "light",
}));
vi.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 }),
}));
vi.mock("expo-constants", () => ({ default: { expoConfig: { version: "1.0.0" } } }));
vi.mock("expo-haptics", () => ({
  impactAsync: vi.fn(),
  notificationAsync: vi.fn(),
  selectionAsync: vi.fn(),
  ImpactFeedbackStyle: { Light: "light", Medium: "medium", Heavy: "heavy" },
  NotificationFeedbackType: { Success: "success", Warning: "warning", Error: "error" },
}));
vi.mock("../theme/ThemeProvider", () => ({
  useAppTheme: () => ({
    theme: createTheme("light", null),
    themeMode: "system",
    resolvedScheme: "light",
    syncServerBrand: true,
    brandTheme: null,
    brandText: null,
    brandName: "AIChat",
    setThemeMode: vi.fn(),
    setSyncServerBrand: vi.fn(),
    applyBranding: vi.fn(),
  }),
}));

import { Button, SwitchRow } from "../components/ui/UiPrimitives";
import type { MobileApiClient } from "../mobile-api-client";
import { createTheme } from "../theme/tokens";
import type { MobilePreferences } from "../types/mobile";
import {
  canSubmitPersonalSettings,
  InfoRow,
  initialPersonalSettingsState as initial,
  personalSettingsReducer as reduce,
  SettingsScreen,
} from "./SettingsScreen";

function loadScoped(scope: number) {
  return reduce(initial, { type: "reload", scope });
}

function readyAt(scope: number, prompt = "服务端提示词", contextEnabled = true) {
  return reduce(loadScoped(scope), { type: "loaded", scope, prompt, contextEnabled });
}

describe("设置页个人设置同步状态", () => {
  it("读取成功后采用服务端值并允许提交", () => {
    const state = readyAt(3, "保持简洁", false);
    expect(state.status).toBe("ready");
    expect(state.prompt).toBe("保持简洁");
    expect(state.contextEnabled).toBe(false);
    expect(canSubmitPersonalSettings(state)).toBe(true);
  });

  it("读取失败时保留错误并禁止提交，避免用默认值覆盖服务端", () => {
    const failed = reduce(loadScoped(1), { type: "failed", scope: 1, message: "网络不可达" });
    expect(failed.status).toBe("error");
    expect(failed.error).toBe("网络不可达");
    expect(canSubmitPersonalSettings(failed)).toBe(false);
  });

  it("切换服务器后旧请求的响应不会写入新服务器", () => {
    const switched = loadScoped(2);
    const staleLoad = reduce(switched, {
      type: "loaded",
      scope: 1,
      prompt: "旧服务器提示词",
      contextEnabled: false,
    });
    expect(staleLoad.status).toBe("loading");
    expect(staleLoad.prompt).toBe("");

    const staleFailure = reduce(switched, { type: "failed", scope: 1, message: "旧请求失败" });
    expect(staleFailure.status).toBe("loading");
    expect(staleFailure.error).toBe(null);
  });

  it("重试会进入加载态并清除上一次错误", () => {
    const failed = reduce(loadScoped(1), { type: "failed", scope: 1, message: "网络不可达" });
    const retried = reduce(failed, { type: "reload", scope: 2 });
    expect(retried.status).toBe("loading");
    expect(retried.error).toBe(null);
    expect(canSubmitPersonalSettings(retried)).toBe(false);
  });

  it("保存中禁止重复提交，也不接受会与在途请求分叉的编辑", () => {
    const ready = readyAt(1);
    const saving = reduce(ready, { type: "saveStarted", scope: 1 });
    expect(saving.saving).toBe(true);
    expect(canSubmitPersonalSettings(saving)).toBe(false);
    expect(reduce(saving, { type: "saveStarted", scope: 1 }).saving).toBe(true);
    expect(reduce(saving, { type: "editPrompt", value: "在途修改" }).prompt).toBe("服务端提示词");
    expect(
      reduce(saving, { type: "setContextEnabled", value: false }).contextEnabled,
    ).toBe(true);
  });

  it("未就绪时忽略保存动作", () => {
    expect(reduce(initial, { type: "saveStarted", scope: 0 }).saving).toBe(false);
    const failed = reduce(loadScoped(1), { type: "failed", scope: 1, message: "读取失败" });
    expect(reduce(failed, { type: "saveStarted", scope: 1 }).saving).toBe(false);
  });

  it("保存成功清除保存态并给出反馈，迟到的结果不串到新服务器", () => {
    const saving = reduce(readyAt(1), { type: "saveStarted", scope: 1 });
    const saved = reduce(saving, { type: "saveSucceeded", scope: 1, message: "个人设置已同步" });
    expect(saved.saving).toBe(false);
    expect(saved.feedback).toBe("个人设置已同步");

    const otherServer = reduce(readyAt(1), { type: "reload", scope: 7 });
    const late = reduce(otherServer, { type: "saveSucceeded", scope: 1, message: "旧服务器已保存" });
    expect(late.feedback).toBe(null);
  });

  it("保存失败保留可编辑状态并显示错误", () => {
    const saving = reduce(readyAt(1), { type: "saveStarted", scope: 1 });
    const failed = reduce(saving, { type: "saveFailed", scope: 1, message: "请求超时" });
    expect(failed.status).toBe("ready");
    expect(failed.saving).toBe(false);
    expect(failed.error).toBe("请求超时");
    expect(canSubmitPersonalSettings(failed)).toBe(true);
  });

  it("InfoRow 允许最多两行换行展示长版本号", () => {
    const row = InfoRow({
      label: "服务端版本",
      value: "v2.4.0-rc.1+20261129",
      theme: createTheme("light", null),
    });
    const children = row.props.children as Array<{ props: Record<string, unknown> }>;
    const valueNode = children[1];
    expect(valueNode.props.numberOfLines).toBe(2);
    expect(valueNode.props.style).toContainEqual(
      expect.objectContaining({ flexShrink: 1 }),
    );
  });
});

function walkElements(node: unknown, visitor: (el: ReactElement<any>) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visitor);
    return;
  }
  const el = node as ReactElement<any>;
  if (el.props) {
    visitor(el);
    if (el.props.children) {
      walkElements(el.props.children, visitor);
    }
  }
}

function makePreferences(overrides: Partial<MobilePreferences> = {}): MobilePreferences {
  return {
    themeMode: "system",
    syncServerBrand: true,
    hapticsEnabled: true,
    voiceLocale: "zh-CN",
    defaultReasoningEnabled: true,
    defaultCotExpanded: false,
    defaultReasoningEffort: "unset",
    defaultWebSearchEnabled: false,
    defaultPythonToolEnabled: false,
    defaultDeepResearchEnabled: false,
    webSearchScope: "",
    autoCheckUpdates: true,
    ...overrides,
  };
}

describe("SettingsScreen 默认展开思维链开关", () => {
  it("渲染默认展开思维链 SwitchRow，绑定 preferences.defaultCotExpanded 并在切换时更新偏好", () => {
    const findCotRow = (defaultCotExpanded: boolean, onUpdatePreferences = vi.fn()) => {
      const tree = SettingsScreen({
        apiClient: {} as MobileApiClient,
        user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
        activeServer: null,
        preferences: makePreferences({ defaultCotExpanded }),
        onUpdatePreferences,
        onOpenServers: vi.fn(),
        onLogout: vi.fn(),
        onBack: vi.fn(),
        isLoggingOut: false,
      });
      const switchRows: Array<ReactElement<any>> = [];
      walkElements(tree, (el) => {
        if (el.type === SwitchRow) {
          switchRows.push(el);
        }
      });
      return {
        row: switchRows.find((el) => el.props.title === "默认展开思维链"),
        switchRows,
        onUpdatePreferences,
      };
    };

    const offResult = findCotRow(false);
    expect(offResult.row).toBeDefined();
    expect(offResult.row?.props.value).toBe(false);
    expect(offResult.row?.props.subtitle).toContain("折叠为单行摘要");

    const reasoningIdx = offResult.switchRows.findIndex(
      (el) => el.props.title === "新对话默认深度思考",
    );
    const cotIdx = offResult.switchRows.findIndex(
      (el) => el.props.title === "默认展开思维链",
    );
    expect(reasoningIdx).toBeGreaterThanOrEqual(0);
    expect(cotIdx).toBe(reasoningIdx + 1);

    offResult.row?.props.onValueChange(true);
    expect(offResult.onUpdatePreferences).toHaveBeenCalledWith({ defaultCotExpanded: true });

    const onResult = findCotRow(true);
    expect(onResult.row?.props.value).toBe(true);
    onResult.row?.props.onValueChange(false);
    expect(onResult.onUpdatePreferences).toHaveBeenCalledWith({ defaultCotExpanded: false });
  });

  it("渲染启动时自动检查更新开关并支持手动触发检查更新", () => {
    const onUpdatePreferences = vi.fn();
    const onCheckForUpdates = vi.fn();
    const tree = SettingsScreen({
      apiClient: {} as MobileApiClient,
      user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
      activeServer: null,
      preferences: makePreferences({ autoCheckUpdates: true }),
      onUpdatePreferences,
      onOpenServers: vi.fn(),
      onLogout: vi.fn(),
      onBack: vi.fn(),
      isLoggingOut: false,
      onCheckForUpdates,
      onOpenUpdatePrompt: vi.fn(),
    });
    const switchRows: Array<ReactElement<any>> = [];
    const buttons: Array<ReactElement<any>> = [];
    walkElements(tree, (el) => {
      if (el.type === SwitchRow) switchRows.push(el);
      if (el.type === Button) buttons.push(el);
    });

    const autoUpdateRow = switchRows.find((el) => el.props.title === "启动时自动检查更新");
    expect(autoUpdateRow).toBeDefined();
    expect(autoUpdateRow?.props.value).toBe(true);
    autoUpdateRow?.props.onValueChange(false);
    expect(onUpdatePreferences).toHaveBeenCalledWith({ autoCheckUpdates: false });

    const checkButton = buttons.find((el) => el.props.label === "检查更新");
    expect(checkButton).toBeDefined();
    checkButton?.props.onPress();
    expect(onCheckForUpdates).toHaveBeenCalledTimes(1);
  });
});

describe("SettingsScreen 非 Android 的在线更新入口", () => {
  it("iOS 不显示无效果的自动检查开关，但保留手动检查入口", () => {
    mockPlatformOS = "ios";
    const tree = SettingsScreen({
      apiClient: {} as MobileApiClient,
      user: { id: 1, username: "alice", role: "USER", status: "ACTIVE" },
      activeServer: null,
      preferences: makePreferences({ autoCheckUpdates: true }),
      onUpdatePreferences: vi.fn(),
      onOpenServers: vi.fn(),
      onLogout: vi.fn(),
      onBack: vi.fn(),
      isLoggingOut: false,
      onCheckForUpdates: vi.fn(),
    });
    const switchRows: Array<ReactElement<any>> = [];
    const buttons: Array<ReactElement<any>> = [];
    walkElements(tree, (el) => {
      if (el.type === SwitchRow) switchRows.push(el);
      if (el.type === Button) buttons.push(el);
    });
    expect(
      switchRows.some((el) => el.props.title === "启动时自动检查更新"),
    ).toBe(false);
    expect(buttons.some((el) => el.props.label === "检查更新")).toBe(true);
    mockPlatformOS = "android";
  });
});
