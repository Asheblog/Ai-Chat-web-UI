import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const hooks: { value: unknown; deps?: readonly unknown[]; cleanup?: () => void }[] = [];
let hook = 0;
let effects: (() => void)[] = [];
const listeners = new Set<(state: string) => void>();
const applyBranding = vi.fn();
const getBranding = vi.fn();
const stored = new Map<string, string>();
const setItem = vi.fn(async (key: string, value: string) => { stored.set(key, value); });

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
      return [slot.value as T, (next: T) => { slot.value = next; }];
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
  ActivityIndicator: () => null, Text: () => null, View: () => null,
  Platform: { OS: "android", Version: 35 },
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  AppState: {
    currentState: "active",
    addEventListener: (_: string, listener: (state: string) => void) => {
      listeners.add(listener);
      return { remove: () => listeners.delete(listener) };
    },
  },
}));
vi.mock("react-native-safe-area-context", () => ({ SafeAreaProvider: () => null, SafeAreaView: () => null }));
vi.mock("expo-status-bar", () => ({ StatusBar: () => null }));
vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => stored.get(key) ?? null,
    setItem: (key: string, value: string) => setItem(key, value),
    removeItem: async (key: string) => { stored.delete(key); },
  },
}));
vi.mock("./server-endpoint-storage", () => ({ loadServerEndpoint: async () => null }));
vi.mock("./storage/auth-token-storage", () => ({
  loadAuthToken: async () => null,
  loadAuthCredentialsResult: async () => ({ status: "missing" as const }),
  saveAuthCredentials: async () => undefined,
  updateAuthCredentialsIfCurrent: async () => null,
  clearAuthCredentialsIfCurrent: async () => false,
  clearAuthToken: async () => undefined,
}));
vi.mock("./native/haptics", () => ({ setHapticsEnabled: () => undefined }));
vi.mock("./theme/ThemeProvider", () => ({
  ThemeProvider: () => null,
  useAppTheme: () => ({ theme: {}, setThemeMode, setSyncServerBrand, applyBranding }),
}));
vi.mock("./mobile-api-client", () => ({
  MobileApiClient: class {
    constructor(private options: { endpoint: string }) {}
    getBranding(options?: { forceRefresh?: boolean }) {
      return getBranding(this.options.endpoint, options);
    }
    ensureFreshSession() { return Promise.resolve(false); }
  },
}));
vi.mock("./components/sheets/ServerManagerSheet", () => ({ ServerManagerSheet: () => null }));
vi.mock("./components/sheets/UpdatePromptSheet", () => ({ UpdatePromptSheet: () => null }));
vi.mock("./update/client-update", () => ({
  checkMobileClientUpdate: vi.fn(async () => ({
    checked: false,
    skippedReason: "disabled",
    skippedVersion: null,
    lastCheckedAt: null,
    lastResult: null,
  })),
  getCurrentMobileVersion: () => "1.0.0",
  skipMobileUpdateVersion: vi.fn(async () => ({ lastCheckedAt: null, skippedVersion: null })),
}));
vi.mock("./components/ui/UiPrimitives", () => ({ Button: () => null }));
vi.mock("./screens/AuthScreen", () => ({ AuthScreen: () => null }));
vi.mock("./screens/EndpointScreen", () => ({ EndpointScreen: () => null }));
vi.mock("./screens/WorkspaceScreen", () => ({ WorkspaceScreen: () => null }));

import App from "./App";
import { ServerManagerSheet } from "./components/sheets/ServerManagerSheet";
import { AuthScreen } from "./screens/AuthScreen";
import { EndpointScreen } from "./screens/EndpointScreen";
import { loadServerProfilesState, saveServerProfilesState } from "./storage/server-profiles";
import type { ServerProfile } from "./types/mobile";

const alpha: ServerProfile = { id: "alpha", endpoint: "https://alpha.example.com", name: "甲站", brandText: "甲站", lastConnectedAt: "" };
const beta: ServerProfile = { id: "beta", endpoint: "https://beta.example.com", name: "乙站", brandText: "乙站", lastConnectedAt: "" };
const setThemeMode = vi.fn();
const setSyncServerBrand = vi.fn();

function render() {
  const root: ReactElement<{ children: ReactElement<{ children: ReactElement }> }> = App();
  const component = root.props.children.props.children.type as () => ReactElement<{ children: [ReactElement, ReactElement, ReactElement] }>;
  hook = 0;
  effects = [];
  const [, screen, manager] = component().props.children;
  for (const effect of effects) effect();
  expect(manager.type).toBe(ServerManagerSheet);
  return { screen, manager: manager.props as Parameters<typeof ServerManagerSheet>[0] };
}

function resumeApp() {
  for (const listener of listeners) {
    listener("background");
    listener("active");
  }
}

async function openApp() {
  render();
  await vi.waitFor(() => expect(render().screen.type).toBe(AuthScreen));
}

describe("应用的服务端品牌同步", () => {
  beforeEach(async () => {
    getBranding.mockReset().mockRejectedValue(new Error("offline"));
    applyBranding.mockClear();
    stored.clear();
    await saveServerProfilesState([alpha, beta], alpha.id);
    setItem.mockClear();
  });

  afterEach(() => {
    for (const slot of hooks) slot.cleanup?.();
    hooks.length = 0;
    vi.unstubAllGlobals();
  });

  it("回到前台强制刷新品牌，连接与恢复保持普通读取", async () => {
    getBranding.mockResolvedValue({ brand_text: "甲站" });
    await openApp();

    // 连接 / 恢复：不强制，允许命中 30 秒读缓存。
    expect(getBranding.mock.calls.length).toBeGreaterThan(0);
    expect(getBranding.mock.calls.every(([, options]) => options === undefined)).toBe(true);

    getBranding.mockClear();
    resumeApp();
    await vi.waitFor(() => expect(getBranding).toHaveBeenCalledTimes(1));
    expect(getBranding).toHaveBeenCalledWith(alpha.endpoint, { forceRefresh: true });
  });

  it("晚到的旧刷新不能把品牌改回去", async () => {
    await openApp();
    const first = Promise.withResolvers<{ brand_text: string }>();
    getBranding.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ brand_text: "最新名称" });
    resumeApp();
    resumeApp();
    await vi.waitFor(() => expect(render().screen.props).toMatchObject({ brandName: "最新名称" }));
    first.resolve({ brand_text: "过时名称" });
    // 让旧请求完成应用状态及模拟 AsyncStorage 的微任务。
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(render().screen.props).toMatchObject({ brandName: "最新名称" });
    expect((await loadServerProfilesState()).profiles[0]?.brandText).toBe("最新名称");
  });

  it("品牌写盘与移除交错时，重启不会恢复已移除服务器", async () => {
    await openApp();
    const pendingWrite = Promise.withResolvers<void>();
    setItem.mockImplementationOnce(async (key, value) => {
      await pendingWrite.promise;
      stored.set(key, value);
    });
    getBranding.mockResolvedValueOnce({ brand_text: "甲站改名" });
    resumeApp();
    await vi.waitFor(() => expect(setItem).toHaveBeenCalled());
    render().manager.onRemoveProfile(alpha.id);
    await new Promise<void>((resolve) => setImmediate(resolve));
    pendingWrite.resolve();
    await vi.waitFor(() => expect(render().manager.profiles.map((p) => p.id)).toEqual([beta.id]));
    const saved = await loadServerProfilesState();
    expect(saved.profiles.map((p) => p.id)).toEqual([beta.id]);
    expect(saved.activeProfileId).toBe(beta.id);
  });

  it("切站后使用新站缓存，不接受旧站迟到的刷新", async () => {
    await openApp();
    const oldRequest = Promise.withResolvers<{ brand_text: string }>();
    getBranding.mockReturnValueOnce(oldRequest.promise);
    resumeApp();
    render().manager.onSelectProfile(beta);
    await vi.waitFor(() => expect(render().screen.props).toMatchObject({ brandName: "乙站" }));

    oldRequest.resolve({ brand_text: "甲站新名称" });
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(render().screen.props).toMatchObject({ brandName: "乙站" });
    expect(await loadServerProfilesState()).toMatchObject({
      activeProfileId: beta.id,
      profiles: [{ id: alpha.id, brandText: "甲站" }, { id: beta.id, brandText: "乙站" }],
    });
  });

  it("添加或输入其他站点地址时不显示当前站点品牌", async () => {
    await openApp();
    expect(render().screen.props).toMatchObject({ brandName: "甲站" });
    const auth = render().screen.props as Parameters<typeof AuthScreen>[0];
    auth.onEditEndpoint();
    expect(render().screen.props).toMatchObject({ brandName: "甲站" });
    const endpoint = render().screen;
    expect(endpoint.type).toBe(EndpointScreen);
    (endpoint.props as Parameters<typeof EndpointScreen>[0]).onEndpointChange(beta.endpoint);
    expect(render().screen.props).toMatchObject({ brandName: null });
    render().manager.onAddNewServer();
    expect(render().screen.props).toMatchObject({
      endpointProtocol: "https",
      endpointInput: "",
      brandName: null,
    });
  });

  it("编辑 http 站点时自动拆分协议与域名，支持协议切换与智能粘贴完整 URL", async () => {
    const lan: ServerProfile = {
      id: "lan",
      endpoint: "http://192.168.1.20:3001",
      name: "内网站",
      brandText: "内网站",
      lastConnectedAt: "",
    };
    await saveServerProfilesState([lan, beta], lan.id);
    await openApp();

    const auth = render().screen.props as Parameters<typeof AuthScreen>[0];
    auth.onEditEndpoint();

    const firstEndpointScreen = render().screen;
    expect(firstEndpointScreen.type).toBe(EndpointScreen);
    expect(firstEndpointScreen.props).toMatchObject({
      endpointProtocol: "http",
      endpointInput: "192.168.1.20:3001",
      normalizedPreview: { ok: true, endpoint: "http://192.168.1.20:3001" },
      brandName: "内网站",
    });

    const props = firstEndpointScreen.props as Parameters<typeof EndpointScreen>[0];
    props.onProtocolChange?.("https");
    expect(render().screen.props).toMatchObject({
      endpointProtocol: "https",
      endpointInput: "192.168.1.20:3001",
      normalizedPreview: { ok: true, endpoint: "https://192.168.1.20:3001" },
      brandName: null,
    });

    props.onEndpointChange("http://192.168.1.20:3001");
    expect(render().screen.props).toMatchObject({
      endpointProtocol: "http",
      endpointInput: "192.168.1.20:3001",
      normalizedPreview: { ok: true, endpoint: "http://192.168.1.20:3001" },
      brandName: "内网站",
    });

    props.onEndpointChange("  https://chat.example.com/sub/");
    expect(render().screen.props).toMatchObject({
      endpointProtocol: "https",
      endpointInput: "chat.example.com/sub/",
      normalizedPreview: { ok: true, endpoint: "https://chat.example.com/sub" },
      brandName: null,
    });

    props.onEndpointChange("http://10.0.0.8:3001");
    expect(render().screen.props).toMatchObject({
      endpointProtocol: "http",
      endpointInput: "10.0.0.8:3001",
      normalizedPreview: { ok: true, endpoint: "http://10.0.0.8:3001" },
    });

    render().manager.onAddNewServer();
    expect(render().screen.props).toMatchObject({
      endpointProtocol: "https",
      endpointInput: "",
      brandName: null,
    });
  });

  it("切换协议重新检测后，旧协议的迟到结果不能成为当前服务器", async () => {
    await openApp();
    render().manager.onAddNewServer();
    const endpoint = () => render().screen.props as Parameters<typeof EndpointScreen>[0];
    const httpHealth = Promise.withResolvers<Response>();
    const healthy = () => Response.json({ success: true });
    const fetchHealth = vi.fn().mockReturnValueOnce(httpHealth.promise).mockResolvedValueOnce(healthy());
    vi.stubGlobal("fetch", fetchHealth);

    endpoint().onEndpointChange("http://lan.example.com:3001");
    endpoint().onSaveEndpoint();
    expect(endpoint().saveState).toBe("checking");
    endpoint().onProtocolChange?.("https");
    endpoint().onSaveEndpoint();
    await vi.waitFor(() => expect(render().screen.props).toMatchObject({
      endpoint: "https://lan.example.com:3001",
    }));

    httpHealth.resolve(healthy());
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(fetchHealth.mock.calls.map(([url]) => url)).toEqual([
      "http://lan.example.com:3001/api/settings/health",
      "https://lan.example.com:3001/api/settings/health",
    ]);
    expect(render().screen.props).toMatchObject({ endpoint: "https://lan.example.com:3001" });
    const saved = await loadServerProfilesState();
    expect(saved.profiles.find((profile) => profile.id === saved.activeProfileId)?.endpoint)
      .toBe("https://lan.example.com:3001");
    expect(saved.profiles.some((profile) => profile.endpoint === "http://lan.example.com:3001")).toBe(false);
  });
});
