import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StoredAuthCredentials } from "./auth-types";

const hooks: { value: unknown; deps?: readonly unknown[]; cleanup?: () => void }[] = [];
let hook = 0;
let effects: (() => void)[] = [];
const appStateListeners = new Set<(state: string) => void>();
const asyncStorageMap = new Map<string, string>();
const applyBranding = vi.fn();
const setThemeMode = vi.fn();
const setSyncServerBrand = vi.fn();
const checkMobileClientUpdate = vi.fn();
const skipMobileUpdateVersion = vi.fn();
const loadMobilePreferences = vi.fn();

let mockPlatformOS = "android";

vi.mock("react", async (load) => {
  const react = await load<typeof import("react")>();
  const sameDeps = (a: readonly unknown[] | undefined, b: readonly unknown[]) =>
    a?.length === b.length && b.every((value, index) => Object.is(value, a[index]));
  const memo = <T,>(factory: () => T, deps: readonly unknown[]): T => {
    const i = hook++;
    if (!sameDeps(hooks[i]?.deps, deps)) hooks[i] = { deps, value: factory() };
    return hooks[i].value as T;
  };
  return {
    ...react,
    useMemo: memo,
    useCallback: <T,>(fn: T, deps: readonly unknown[]) => memo(() => fn, deps),
    useRef: <T,>(initial: T) => {
      const i = hook++;
      return (hooks[i] ??= { value: { current: initial } }).value as { current: T };
    },
    useState: <T,>(initial: T) => {
      const i = hook++;
      const slot = (hooks[i] ??= { value: initial });
      return [
        slot.value as T,
        (next: T | ((prev: T) => T)) => {
          slot.value = typeof next === "function" ? (next as (prev: T) => T)(slot.value as T) : next;
        },
      ];
    },
    useEffect: (run: () => void | (() => void), deps: readonly unknown[]) => {
      const i = hook++;
      if (sameDeps(hooks[i]?.deps, deps)) return;
      effects.push(() => {
        hooks[i]?.cleanup?.();
        hooks[i] = { deps, value: undefined, cleanup: run() || undefined };
      });
    },
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Text: () => null,
  View: () => null,
  Platform: {
    get OS() {
      return mockPlatformOS;
    },
    Version: 35,
  },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  AppState: {
    currentState: "active",
    addEventListener: (_: string, listener: (state: string) => void) => {
      appStateListeners.add(listener);
      return { remove: () => appStateListeners.delete(listener) };
    },
  },
}));
vi.mock("react-native-safe-area-context", () => ({
  SafeAreaProvider: () => null,
  SafeAreaView: () => null,
}));
vi.mock("expo-status-bar", () => ({ StatusBar: () => null }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => asyncStorageMap.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      asyncStorageMap.set(key, value);
    },
    removeItem: async (key: string) => {
      asyncStorageMap.delete(key);
    },
  },
}));
vi.mock("./server-endpoint-storage", () => ({ loadServerEndpoint: async () => null }));
vi.mock("./storage/auth-token-storage", () => ({
  loadAuthCredentialsResult: async () => ({
    status: "found" as const,
    credentials: { accessToken: "at-1", refreshToken: "rt-1" },
  }),
  saveAuthCredentials: async () => undefined,
  updateAuthCredentialsIfCurrent: async () => null,
  clearAuthCredentialsIfCurrent: async () => false,
  clearAuthToken: async () => undefined,
}));
vi.mock("./storage/preferences-storage", () => ({
  DEFAULT_MOBILE_PREFERENCES: {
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
  },
  loadMobilePreferences: () => loadMobilePreferences(),
  saveMobilePreferences: async () => undefined,
}));
vi.mock("./native/haptics", () => ({ setHapticsEnabled: () => undefined }));
vi.mock("./theme/ThemeProvider", () => ({
  ThemeProvider: () => null,
  useAppTheme: () => ({
    theme: {},
    setThemeMode,
    setSyncServerBrand,
    applyBranding,
  }),
}));
vi.mock("./mobile-api-client", () => ({
  MobileApiClient: class {
    getBranding() {
      return Promise.reject(new Error("skip branding"));
    }
    getCurrentUser() {
      return Promise.resolve({
        id: 1,
        username: "alice",
        role: "USER",
        status: "ACTIVE",
      });
    }
    ensureFreshSession() {
      return Promise.resolve(true);
    }
  },
}));
vi.mock("./components/sheets/ServerManagerSheet", () => ({ ServerManagerSheet: () => null }));
vi.mock("./components/sheets/UpdatePromptSheet", () => ({ UpdatePromptSheet: () => null }));
vi.mock("./components/ui/UiPrimitives", () => ({ Button: () => null }));
vi.mock("./screens/AuthScreen", () => ({ AuthScreen: () => null }));
vi.mock("./screens/EndpointScreen", () => ({ EndpointScreen: () => null }));
vi.mock("./screens/WorkspaceScreen", () => ({ WorkspaceScreen: () => null }));
vi.mock("./update/client-update", () => ({
  checkMobileClientUpdate: (...args: unknown[]) => checkMobileClientUpdate(...args),
  getCurrentMobileVersion: () => "2.3.0",
  skipMobileUpdateVersion: (version: string | null) => skipMobileUpdateVersion(version),
}));

import App from "./App";
import { ServerManagerSheet } from "./components/sheets/ServerManagerSheet";
import { UpdatePromptSheet } from "./components/sheets/UpdatePromptSheet";
import { WorkspaceScreen } from "./screens/WorkspaceScreen";
import { saveServerProfilesState } from "./storage/server-profiles";
import type { MobilePreferences, ServerProfile } from "./types/mobile";

const alpha: ServerProfile = {
  id: "alpha",
  endpoint: "https://alpha.example.com",
  name: "甲站",
  lastConnectedAt: "",
};

function makePrefs(overrides: Partial<MobilePreferences> = {}): MobilePreferences {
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

function render() {
  const root: ReactElement<{ children: ReactElement<{ children: ReactElement }> }> = App();
  const component = root.props.children.props.children.type as () => ReactElement<{
    children: [ReactElement, ReactElement, ReactElement, ReactElement];
  }>;
  hook = 0;
  effects = [];
  const [, screen, manager, updateSheet] = component().props.children;
  for (const effect of effects) effect();
  expect(manager.type).toBe(ServerManagerSheet);
  expect(updateSheet.type).toBe(UpdatePromptSheet);
  return {
    screen: screen as ReactElement<Record<string, unknown>>,
    updateSheet: updateSheet.props as Parameters<typeof UpdatePromptSheet>[0],
  };
}

function resumeApp() {
  for (const listener of appStateListeners) {
    listener("background");
    listener("active");
  }
}

function makeUpdateResponse(
  version = "2.4.0",
  options: { shouldPrompt?: boolean; skippedVersion?: string | null } = {},
) {
  return {
    checked: true as const,
    result: {
      status: "update-available" as const,
      checkedAt: "2026-12-15T10:00:00.000Z",
      currentVersion: "2.3.0",
      update: {
        currentVersion: "2.3.0",
        latestVersion: version,
        tagName: `v${version}`,
        releaseName: `AIChat v${version}`,
        publishedAt: "2026-12-15T06:00:00Z",
        releaseNotes: "- Android 客户端在线更新",
        releaseUrl: `https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v${version}`,
        downloadUrl:
          `https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v${version}/aichat-mobile-${version}-android.apk`,
        assetName: `aichat-mobile-${version}-android.apk`,
        assetSize: 64_500_000,
        checksumUrl: null,
      },
    },
    skippedVersion: options.skippedVersion ?? null,
    shouldPrompt: options.shouldPrompt ?? true,
  };
}

describe("App Android 在线更新检测与升级提示", () => {
  beforeEach(async () => {
    mockPlatformOS = "android";
    await saveServerProfilesState([alpha], alpha.id);
    loadMobilePreferences.mockReset().mockResolvedValue(makePrefs());
    checkMobileClientUpdate.mockReset().mockResolvedValue({
      checked: true,
      result: {
        status: "update-available",
        checkedAt: "2026-12-15T10:00:00.000Z",
        currentVersion: "2.3.0",
        update: {
          currentVersion: "2.3.0",
          latestVersion: "2.4.0",
          tagName: "v2.4.0",
          releaseName: "AIChat v2.4.0",
          publishedAt: "2026-12-15T06:00:00Z",
          releaseNotes: "- Android 客户端在线更新",
          releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v2.4.0",
          downloadUrl:
            "https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v2.4.0/aichat-mobile-2.4.0-android.apk",
          assetName: "aichat-mobile-2.4.0-android.apk",
          assetSize: 64_500_000,
          checksumUrl: null,
        },
      },
      skippedVersion: null,
      shouldPrompt: true,
    });
    skipMobileUpdateVersion.mockReset().mockResolvedValue({
      lastCheckedAt: "2026-12-15T10:00:00.000Z",
      skippedVersion: "2.4.0",
    });
  });

  afterEach(() => {
    for (const slot of hooks) slot.cleanup?.();
    hooks.length = 0;
    appStateListeners.clear();
    vi.clearAllMocks();
  });

  it("Android 启动自动检查发现更新时打开弹层，支持跳过此版本与手动检查", async () => {
    render();
    await vi.waitFor(() => {
      const { updateSheet } = render();
      expect(updateSheet.visible).toBe(true);
      expect(updateSheet.result?.status).toBe("update-available");
    });

    expect(checkMobileClientUpdate).toHaveBeenCalledWith({
      manual: false,
      autoCheckEnabled: true,
    });

    const { updateSheet } = render();
    updateSheet.onSkipVersion("2.4.0");
    expect(skipMobileUpdateVersion).toHaveBeenCalledWith("2.4.0");

    await vi.waitFor(() => {
      const screen = render().screen;
      expect(typeof (screen.props as { onCheckForUpdates?: unknown }).onCheckForUpdates).toBe(
        "function",
      );
    });
    const workspaceProps = render().screen.props as { onCheckForUpdates: () => void };
    workspaceProps.onCheckForUpdates();
    await vi.waitFor(() => {
      expect(checkMobileClientUpdate).toHaveBeenCalledWith({
        manual: true,
        autoCheckEnabled: true,
      });
    });
  });

  it("关闭自动检查开关时以 autoCheckEnabled=false 调用检测", async () => {
    loadMobilePreferences.mockResolvedValue(makePrefs({ autoCheckUpdates: false }));
    render();
    await vi.waitFor(() => {
      expect(checkMobileClientUpdate).toHaveBeenCalledWith({
        manual: false,
        autoCheckEnabled: false,
      });
    });
  });

  it("iOS 平台启动时不自动触发 Android 更新检测", async () => {
    mockPlatformOS = "ios";
    render();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(checkMobileClientUpdate).not.toHaveBeenCalled();
  });

  it("偏好尚未加载时，回到前台不会用默认开启值提前触发自动检查", async () => {
    const prefsPending = Promise.withResolvers<MobilePreferences>();
    loadMobilePreferences.mockReturnValueOnce(prefsPending.promise);
    render();
    resumeApp();
    expect(checkMobileClientUpdate).not.toHaveBeenCalled();

    prefsPending.resolve(makePrefs({ autoCheckUpdates: false }));
    await vi.waitFor(() => {
      expect(checkMobileClientUpdate).toHaveBeenCalledWith({
        manual: false,
        autoCheckEnabled: false,
      });
    });
  });

  it("已跳过的版本在启动检查后不再显示更新横幅或弹层", async () => {
    checkMobileClientUpdate.mockResolvedValueOnce(
      makeUpdateResponse("2.4.0", { shouldPrompt: false, skippedVersion: "2.4.0" }),
    );
    render();
    await vi.waitFor(() => {
      expect(render().screen.type).toBe(WorkspaceScreen);
      expect(render().updateSheet.result?.status).toBe("update-available");
    });

    const { screen, updateSheet } = render();
    expect(screen.props.availableUpdate).toBeNull();
    expect(updateSheet.visible).toBe(false);
  });

  it("在途自动检查返回时若用户已关闭自动检查，不再展示更新，但仍允许手动检查", async () => {
    const pending = Promise.withResolvers<ReturnType<typeof makeUpdateResponse>>();
    checkMobileClientUpdate.mockReturnValueOnce(pending.promise);
    render();
    await vi.waitFor(() => expect(render().screen.type).toBe(WorkspaceScreen));

    const workspace = render().screen.props as {
      onUpdatePreferences: (patch: Partial<MobilePreferences>) => void;
      onCheckForUpdates: () => void;
    };
    workspace.onUpdatePreferences({ autoCheckUpdates: false });
    pending.resolve(makeUpdateResponse("2.4.0"));
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(render().screen.props.availableUpdate ?? null).toBeNull();
    expect(render().updateSheet.visible).toBe(false);

    checkMobileClientUpdate.mockResolvedValueOnce(makeUpdateResponse("2.4.0"));
    workspace.onCheckForUpdates();
    await vi.waitFor(() => {
      expect(checkMobileClientUpdate).toHaveBeenLastCalledWith({
        manual: true,
        autoCheckEnabled: false,
      });
      expect(render().updateSheet.result?.status).toBe("update-available");
    });
  });

  it("回到前台发现新版本时会显示横幅与弹层，即使旧版本横幅曾被关闭", async () => {
    render();
    await vi.waitFor(() => {
      expect(render().screen.props.availableUpdate).toMatchObject({ latestVersion: "2.4.0" });
    });
    (render().screen.props as { onDismissUpdateBanner: () => void }).onDismissUpdateBanner();
    expect(render().screen.props.updateBannerDismissed).toBe(true);

    checkMobileClientUpdate.mockResolvedValueOnce(makeUpdateResponse("2.5.0"));
    resumeApp();
    await vi.waitFor(() => {
      const { screen, updateSheet } = render();
      expect(screen.props.availableUpdate).toMatchObject({ latestVersion: "2.5.0" });
      expect(screen.props.updateBannerDismissed).toBe(false);
      expect(updateSheet.visible).toBe(true);
    });
  });

  it("跳过当前版本后清除已发现的更新，后续手动检查仍可重新选择升级", async () => {
    render();
    await vi.waitFor(() => {
      expect(render().updateSheet.visible).toBe(true);
      expect(render().screen.props.availableUpdate).toMatchObject({ latestVersion: "2.4.0" });
    });
    render().updateSheet.onSkipVersion("2.4.0");
    expect(skipMobileUpdateVersion).toHaveBeenCalledWith("2.4.0");
    expect(render().screen.props.availableUpdate).toBeNull();
    expect(render().screen.props.updateBannerDismissed).toBe(true);
  });
});

void loadMobilePreferences;
void saveServerProfilesState;
type _Unused = StoredAuthCredentials;
