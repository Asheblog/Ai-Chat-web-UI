import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { AuthSession, MobileUser, StoredAuthCredentials } from "./auth-types";

const hooks: { value: unknown; deps?: readonly unknown[]; cleanup?: () => void }[] = [];
let hook = 0;
let effects: (() => void)[] = [];
const appStateListeners = new Set<(state: string) => void>();
const stored = new Map<string, string>();

const loadAuthCredentialsResult = vi.fn();
const saveAuthCredentials = vi.fn();
const updateAuthCredentialsIfCurrent = vi.fn();
const clearAuthCredentialsIfCurrent = vi.fn();
const clearAuthToken = vi.fn();

const clientState = {
  lastOptions: null as {
    endpoint: string;
    deviceName?: string;
    getCredentials?: () => StoredAuthCredentials | null;
    onCredentialsRefreshed?: (next: StoredAuthCredentials) => Promise<void> | void;
    onUnauthorized?: (
      failedToken: string,
      info?: { reason?: string; message?: string; failedRefreshToken?: string | null },
    ) => Promise<void> | void;
  } | null,
  getCurrentUser: vi.fn(),
  ensureFreshSession: vi.fn(),
  logout: vi.fn(),
};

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
  Platform: { OS: "android", Version: 35 },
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
    getItem: async (key: string) => stored.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      stored.set(key, value);
    },
    removeItem: async (key: string) => {
      stored.delete(key);
    },
  },
}));
vi.mock("./server-endpoint-storage", () => ({ loadServerEndpoint: async () => null }));
vi.mock("./storage/auth-token-storage", () => ({
  loadAuthCredentialsResult: (...args: unknown[]) => loadAuthCredentialsResult(...args),
  saveAuthCredentials: (...args: unknown[]) => saveAuthCredentials(...args),
  updateAuthCredentialsIfCurrent: (...args: unknown[]) => updateAuthCredentialsIfCurrent(...args),
  clearAuthCredentialsIfCurrent: (...args: unknown[]) => clearAuthCredentialsIfCurrent(...args),
  clearAuthToken: (...args: unknown[]) => clearAuthToken(...args),
}));
vi.mock("./native/haptics", () => ({ setHapticsEnabled: () => undefined }));
vi.mock("./theme/ThemeProvider", () => ({
  ThemeProvider: () => null,
  useAppTheme: () => ({
    theme: {},
    setThemeMode: vi.fn(),
    setSyncServerBrand: vi.fn(),
    applyBranding: vi.fn(),
  }),
}));
vi.mock("./mobile-api-client", () => ({
  MobileApiClient: class {
    constructor(options: NonNullable<typeof clientState.lastOptions>) {
      clientState.lastOptions = options;
    }
    getBranding() {
      return Promise.reject(new Error("skip branding"));
    }
    getCurrentUser() {
      return clientState.getCurrentUser(clientState.lastOptions);
    }
    ensureFreshSession() {
      return clientState.ensureFreshSession();
    }
    logout() {
      return clientState.logout();
    }
  },
}));
vi.mock("./components/sheets/ServerManagerSheet", () => ({ ServerManagerSheet: () => null }));
vi.mock("./components/ui/UiPrimitives", () => ({ Button: () => null }));
vi.mock("./screens/AuthScreen", () => ({ AuthScreen: () => null }));
vi.mock("./screens/EndpointScreen", () => ({ EndpointScreen: () => null }));
vi.mock("./screens/WorkspaceScreen", () => ({ WorkspaceScreen: () => null }));

import App from "./App";
import { ServerManagerSheet } from "./components/sheets/ServerManagerSheet";
import { AuthScreen } from "./screens/AuthScreen";
import { EndpointScreen } from "./screens/EndpointScreen";
import { WorkspaceScreen } from "./screens/WorkspaceScreen";
import { saveServerProfilesState } from "./storage/server-profiles";
import type { ServerProfile } from "./types/mobile";

const alpha: ServerProfile = {
  id: "alpha",
  endpoint: "https://alpha.example.com",
  name: "甲站",
  lastConnectedAt: "",
};
const beta: ServerProfile = {
  id: "beta",
  endpoint: "https://beta.example.com",
  name: "乙站",
  lastConnectedAt: "",
};
const alice: MobileUser = {
  id: 1,
  username: "alice",
  role: "USER",
  status: "ACTIVE",
};

function render() {
  const root: ReactElement<{ children: ReactElement<{ children: ReactElement }> }> = App();
  const component = root.props.children.props.children.type as () => ReactElement<{
    children: [ReactElement, ReactElement, ReactElement];
  }>;
  hook = 0;
  effects = [];
  const [, screen, manager] = component().props.children;
  for (const effect of effects) effect();
  expect(manager.type).toBe(ServerManagerSheet);
  return {
    screen: screen as ReactElement<Record<string, unknown>>,
    manager: manager.props as Parameters<typeof ServerManagerSheet>[0],
  };
}

function resumeApp() {
  for (const listener of appStateListeners) {
    listener("background");
    listener("active");
  }
}

describe("App 认证恢复、前台保活与状态机防竞态", () => {
  beforeEach(async () => {
    stored.clear();
    await saveServerProfilesState([alpha, beta], alpha.id);
    loadAuthCredentialsResult.mockReset().mockResolvedValue({ status: "missing" });
    saveAuthCredentials.mockReset().mockResolvedValue(undefined);
    updateAuthCredentialsIfCurrent.mockReset().mockImplementation(async (_p, _old, next) => next);
    clearAuthCredentialsIfCurrent.mockReset().mockResolvedValue(true);
    clearAuthToken.mockReset().mockResolvedValue(undefined);
    clientState.lastOptions = null;
    clientState.getCurrentUser.mockReset().mockResolvedValue(alice);
    clientState.ensureFreshSession.mockReset().mockResolvedValue(false);
    clientState.logout.mockReset().mockResolvedValue(undefined);
  });

  afterEach(() => {
    for (const slot of hooks) slot.cleanup?.();
    hooks.length = 0;
    appStateListeners.clear();
    vi.restoreAllMocks();
  });

  it("Keystore 读取异常进入可重试的 RestoreFailureView，而非静默落到登录页，且前台恢复自动重试", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    loadAuthCredentialsResult
      .mockResolvedValueOnce({ status: "error", error: new Error("KeyStoreException") })
      .mockResolvedValueOnce({
        status: "found",
        credentials: { accessToken: "at-1", refreshToken: "rt-1" },
      });

    render();
    await vi.waitFor(() => {
      const screen = render().screen;
      expect((screen.type as { name?: string }).name).toBe("RestoreFailureView");
      expect(screen.props.message).toContain("无法读取本机安全凭据存储");
    });

    // 切回前台自动重试并进入工作区。
    resumeApp();
    await vi.waitFor(() => {
      expect(render().screen.type).toBe(WorkspaceScreen);
    });
  });

  it("RestoreFailureView 点更换服务器后再点返回，不闪现 AuthScreen 而是回到加载态", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    loadAuthCredentialsResult.mockResolvedValueOnce({
      status: "error",
      error: new Error("Keystore busy"),
    });

    render();
    await vi.waitFor(() => {
      expect((render().screen.type as { name?: string }).name).toBe("RestoreFailureView");
    });

    const failureProps = render().screen.props as { onEditServer: () => void };
    failureProps.onEditServer();
    expect(render().screen.type).toBe(EndpointScreen);

    // 返回时让下一次读取挂起，确认立即展示 LoadingView 而非 AuthScreen。
    const pendingRead = Promise.withResolvers<{ status: "missing" }>();
    loadAuthCredentialsResult.mockReturnValueOnce(pendingRead.promise);

    const endpointProps = render().screen.props as { onCancelEdit?: () => void };
    endpointProps.onCancelEdit?.();

    const afterCancel = render().screen;
    expect((afterCancel.type as { name?: string }).name).toBe("LoadingView");
    expect(afterCancel.type).not.toBe(AuthScreen);

    pendingRead.resolve({ status: "missing" });
    await vi.waitFor(() => expect(render().screen.type).toBe(AuthScreen));
  });

  it("冷启动刷新成功后以刷新后的新凭证进入 WorkspaceScreen，前台恢复触发 ensureFreshSession", async () => {
    loadAuthCredentialsResult.mockResolvedValueOnce({
      status: "found",
      credentials: { accessToken: "at-expired", refreshToken: "rt-1" },
    });
    clientState.getCurrentUser.mockImplementationOnce(async (opts) => {
      await opts.onCredentialsRefreshed?.({
        accessToken: "at-fresh",
        refreshToken: "rt-2",
        accessExpiresAt: "2099-01-01T00:00:00.000Z",
      });
      return alice;
    });

    render();
    await vi.waitFor(() => expect(render().screen.type).toBe(WorkspaceScreen));
    expect(clientState.lastOptions?.getCredentials?.()).toMatchObject({
      accessToken: "at-fresh",
      refreshToken: "rt-2",
    });

    resumeApp();
    expect(clientState.ensureFreshSession).toHaveBeenCalledTimes(1);
  });

  it("登录写盘失败重试一次，仍失败时在 WorkspaceScreen 展示非阻塞提醒", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    saveAuthCredentials.mockRejectedValue(new Error("Keystore write failed"));

    render();
    await vi.waitFor(() => expect(render().screen.type).toBe(AuthScreen));

    const authProps = render().screen.props as {
      onAuthenticated: (session: AuthSession) => Promise<void>;
    };
    await authProps.onAuthenticated({
      token: "at-new",
      refreshToken: "rt-new",
      user: alice,
    });

    expect(saveAuthCredentials).toHaveBeenCalledTimes(2);
    const workspace = render().screen;
    expect(workspace.type).toBe(WorkspaceScreen);
    expect(workspace.props.persistenceWarning).toContain("安全存储写入失败");
  });

  it("在线会话遇到终端 401 时落回 AuthScreen 并展示清晰的过期/撤销提示", async () => {
    loadAuthCredentialsResult.mockResolvedValueOnce({
      status: "found",
      credentials: { accessToken: "at-1", refreshToken: "rt-1" },
    });

    render();
    await vi.waitFor(() => expect(render().screen.type).toBe(WorkspaceScreen));

    await clientState.lastOptions?.onUnauthorized?.("at-1", {
      reason: "AUTH_SESSION_REVOKED",
      message: "Session revoked",
      failedRefreshToken: "rt-1",
    });

    const auth = render().screen;
    expect(auth.type).toBe(AuthScreen);
    expect(auth.props.noticeMessage).toContain("会话已被撤销");
    expect(clearAuthCredentialsIfCurrent).toHaveBeenCalledWith("alpha", "at-1", "rt-1");
  });

  it("登出请求途中切换到其它服务器时，旧服务器的 logout finally 不得清掉新服务器会话", async () => {
    const logoutGate = Promise.withResolvers<void>();
    clientState.logout.mockReturnValueOnce(logoutGate.promise);

    loadAuthCredentialsResult
      .mockResolvedValueOnce({
        status: "found",
        credentials: { accessToken: "at-alpha", refreshToken: "rt-alpha" },
      })
      .mockResolvedValueOnce({
        status: "found",
        credentials: { accessToken: "at-beta", refreshToken: "rt-beta" },
      });

    render();
    await vi.waitFor(() => expect(render().screen.type).toBe(WorkspaceScreen));

    // 在甲站触发登出（网络尚未返回），随后立刻切换到乙站。
    const alphaWorkspace = render().screen.props as { onLogout: () => void };
    alphaWorkspace.onLogout();
    render().manager.onSelectProfile(beta);
    await vi.waitFor(() => {
      const screen = render().screen;
      expect(screen.type).toBe(WorkspaceScreen);
      expect((screen.props.activeServer as ServerProfile).id).toBe("beta");
    });

    // 此时甲站 logout 完成：只清理甲站存储，不得把乙站踢下线。
    logoutGate.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));

    const betaWorkspace = render().screen;
    expect(betaWorkspace.type).toBe(WorkspaceScreen);
    expect((betaWorkspace.props.activeServer as ServerProfile).id).toBe("beta");
    expect(clearAuthToken).toHaveBeenCalledWith("alpha");
  });
});
