// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridge, ProxyRequest, ProxyResponse } from "../../shared/ipc-contract";
import type { DesktopUser, ServerProfile } from "../../shared/types";
import type { DesktopApiClient } from "../api/desktop-api-client";
import { DEFAULT_DESKTOP_PREFERENCES } from "../domain/preferences";
import {
  canSubmitPersonalSettings,
  initialPersonalSettingsState,
  personalSettingsReducer,
  SettingsView,
} from "./SettingsView";
import { resetDesktopWebSettingsIfLoaded } from "../web-settings/runtime-context";

const currentDir = dirname(fileURLToPath(import.meta.url));

const SERVER: ServerProfile = {
  id: "srv-1",
  name: "Studio",
  endpoint: "https://chat.example.com",
  lastConnectedAt: "2026-11-30T10:00:00.000Z",
};

const ADMIN: DesktopUser = { id: 1, username: "alice", role: "ADMIN", status: "ACTIVE" };
const MEMBER: DesktopUser = { id: 2, username: "bob", role: "USER", status: "ACTIVE" };

type Reply = { status?: number; data: unknown; contentType?: string };

type Router = (req: ProxyRequest) => Reply | null;

let originalMatchMedia: typeof window.matchMedia | undefined;

beforeEach(() => {
  originalMatchMedia = window.matchMedia;
  window.matchMedia = ((query: string) => ({
    matches: query.includes("min-width: 768px"),
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
});

afterEach(() => {
  cleanup();
  resetDesktopWebSettingsIfLoaded();
  delete (window as { aichatDesktop?: DesktopBridge }).aichatDesktop;
  if (originalMatchMedia) window.matchMedia = originalMatchMedia;
});

/** 安装桌面桥：Web 设置走 rawEnvelope，desktop 原生客户端走解包数据。 */
function installBridge(router: Router, options?: { role?: DesktopUser }) {
  const user = options?.role ?? ADMIN;
  const openExternal = vi.fn().mockResolvedValue(true);
  const request = vi.fn(async (req: ProxyRequest): Promise<ProxyResponse> => {
    const reply = router(req) ?? { status: 404, data: { success: false, error: "not found" } };
    const status = reply.status ?? 200;
    if (status >= 400) {
      return {
        ok: false,
        status,
        message: "request failed",
        rawBody: reply.data,
        contentType: reply.contentType ?? "application/json",
      };
    }
    return {
      ok: true,
      status,
      data: req.rawEnvelope ? { success: true, data: reply.data } : reply.data,
      contentType: reply.contentType ?? "application/json",
    };
  });

  (window as unknown as { aichatDesktop: DesktopBridge }).aichatDesktop = {
    api: {
      request,
      uploadMultipart: vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        data: { success: true, data: {} },
        contentType: "application/json",
      }),
      streamStart: vi.fn().mockResolvedValue({ ok: true }),
      streamAbort: vi.fn().mockResolvedValue(undefined),
      onStreamEvent: vi.fn(() => () => {}),
      resolveMediaUrl: (_profileId: string, rawUrl: string, endpoint: string) =>
        rawUrl.startsWith("/") ? `${endpoint}${rawUrl}` : rawUrl,
    },
    native: { openExternal },
  } as unknown as DesktopBridge;

  return { request, openExternal, user };
}

/** 默认路由：账号、个人设置、系统设置、app-info、分享列表。 */
function defaultRouter(user: DesktopUser): Router {
  return (req) => {
    const path = req.path.split("?")[0];
    if (path === "/api/auth/actor") {
      return {
        data: {
          actor: { type: "user", id: user.id, username: user.username, role: user.role, status: user.status },
          user: { ...user, createdAt: "2026-11-30T10:00:00.000Z" },
          quota: null,
        },
      };
    }
    if (path === "/api/settings/personal") {
      return { data: { personal_prompt: "简洁回答", context_enabled: true } };
    }
    if (path === "/api/settings/system") {
      return { data: { brand_text: "Studio", brand_primary: "#0F766E" } };
    }
    if (path === "/api/settings/app-info") {
      return { data: { version: "2.3.0", limits: { system_prompt_max_length: 12000 } } };
    }
    if (path === "/api/shares") {
      return {
        data: {
          shares: [
            {
              id: 7,
              token: "share-token-7",
              title: "被分享的对话",
              sessionId: 10,
              sessionTitle: "会话",
              createdAt: "2026-11-30T10:00:00.000Z",
              expiresAt: null,
              revokedAt: null,
            },
          ],
        },
      };
    }
    return null;
  };
}

function createMockApiClient(): DesktopApiClient {
  return {
    getAppInfo: vi.fn().mockResolvedValue({ version: "2.3.0" }),
    getPersonalSettings: vi.fn().mockResolvedValue({ personal_prompt: "", context_enabled: true }),
    updatePersonalSettings: vi.fn().mockResolvedValue({ personal_prompt: "", context_enabled: true }),
  } as unknown as DesktopApiClient;
}

function renderSettings(options?: {
  user?: DesktopUser;
  suspended?: boolean;
  initialLeaf?: string;
  onBack?: () => void;
  onLogout?: () => void;
  onOpenServers?: () => void;
  onUpdatePreferences?: (patch: Partial<typeof DEFAULT_DESKTOP_PREFERENCES>) => void;
  onUserUpdated?: (user: DesktopUser) => void;
  onBrandingChanged?: () => void;
  onCheckForUpdates?: () => void;
  onOpenUpdateModal?: () => void;
  router?: Router;
}) {
  const user = options?.user ?? ADMIN;
  const bridge = installBridge(options?.router ?? defaultRouter(user), { role: user });
  const onBack = options?.onBack ?? vi.fn();
  const onLogout = options?.onLogout ?? vi.fn();
  const onOpenServers = options?.onOpenServers ?? vi.fn();
  const onUpdatePreferences = options?.onUpdatePreferences ?? vi.fn();

  const view = render(
    <SettingsView
      activeServer={SERVER}
      apiClient={createMockApiClient()}
      desktopVersion="1.0.0"
      initialLeaf={options?.initialLeaf}
      isLoggingOut={false}
      onBack={onBack}
      onBrandingChanged={options?.onBrandingChanged}
      onCheckForUpdates={options?.onCheckForUpdates}
      onLogout={onLogout}
      onOpenServers={onOpenServers}
      onOpenUpdateModal={options?.onOpenUpdateModal}
      onUpdatePreferences={onUpdatePreferences}
      onUserUpdated={options?.onUserUpdated}
      preferences={DEFAULT_DESKTOP_PREFERENCES}
      suspended={options?.suspended}
      user={user}
    />,
  );

  return { ...view, ...bridge, onBack, onLogout, onOpenServers, onUpdatePreferences };
}

const LAZY_TIMEOUT = { timeout: 20_000 };

/** 展开一级分区（sections 布局默认只展开当前 activeMain）。 */
async function expandSection(name: string) {
  const section = await screen.findByRole("button", { name: new RegExp(`^${name}$`) }, LAZY_TIMEOUT);
  if (section.getAttribute("aria-expanded") !== "true") {
    fireEvent.click(section);
  }
  return section;
}

describe("SettingsView (桌面端复用 Web 完整设置)", () => {
  it("guards personal settings reducer against stale scopes and failed loads", () => {
    const loading = personalSettingsReducer(initialPersonalSettingsState, { type: "reload", scope: 2 });
    expect(canSubmitPersonalSettings(loading)).toBe(false);

    const ignoredStale = personalSettingsReducer(loading, {
      type: "loaded",
      scope: 1,
      prompt: "stale",
      contextEnabled: false,
    });
    expect(ignoredStale.status).toBe("loading");

    const failed = personalSettingsReducer(loading, { type: "failed", scope: 2, message: "network error" });
    expect(canSubmitPersonalSettings(failed)).toBe(false);

    const ready = personalSettingsReducer(loading, {
      type: "loaded",
      scope: 2,
      prompt: "be concise",
      contextEnabled: true,
    });
    expect(canSubmitPersonalSettings(ready)).toBe(true);
  });

  it("keeps full-width chat layout and the new full-size settings modal CSS contract", () => {
    const tokensCss = readFileSync(resolve(currentDir, "../styles/tokens.css"), "utf8");
    const appCss = readFileSync(resolve(currentDir, "../styles/app.css"), "utf8");

    // 对话区：全宽布局保持不变
    expect(tokensCss).not.toContain("--chat-max-width");
    expect(appCss).not.toContain("--chat-max-width");
    expect(appCss).toMatch(/\.chat-column\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*none;/s);
    expect(appCss).toMatch(/\.composer-inner\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*none;/s);
    expect(appCss).toMatch(/\.msg-user-bubble\s*\{[^}]*max-width:\s*min\(72%,\s*720px\);/s);
    expect(appCss).toContain("@media (max-width: 767px)");
    expect(appCss).toContain("--chat-edge-padding: 16px");
    expect(appCss).toContain("padding: 20px var(--chat-edge-padding) 24px");
    expect(appCss).toContain("padding: 10px var(--chat-edge-padding) 16px");
    expect(appCss).toContain("@media (width < 620px)");

    // 设置弹层：改为与 Web 一致的宽屏尺寸，层级降到 Radix 浮层之下
    expect(appCss).toMatch(/\.settings-modal-backdrop\s*\{[^}]*z-index:\s*45;/s);
    expect(appCss).toMatch(
      /\.settings-modal\s*\{[^}]*width:\s*min\(1320px,\s*calc\(100vw - 32px\)\);[^}]*height:\s*min\(calc\(100vh - 64px\),\s*92vh\);/s,
    );
    expect(appCss).toContain(".settings-close-btn--floating");
    expect(appCss).toContain("@media (max-width: 639px)");
  });

  it("renders the complete Web settings tree for admins (personal + system + desktop)", async () => {
    renderSettings();

    const dialog = screen.getByRole("dialog", { name: "设置与偏好" });
    expect(dialog).toHaveAttribute("aria-modal", "true");

    // 懒加载宿主就绪（首次转换整个 Web 设置闭包，需放宽超时）
    expect(await screen.findByRole("button", { name: "个人设置" }, LAZY_TIMEOUT)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "系统设置" }, LAZY_TIMEOUT)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "桌面客户端" }, LAZY_TIMEOUT)).toBeInTheDocument();
    // 管理员可见设置搜索
    expect(screen.getByLabelText("搜索设置")).toBeInTheDocument();
    // 默认落在个人偏好
    expect(await screen.findByRole("button", { name: "偏好设置" }, LAZY_TIMEOUT)).toBeInTheDocument();
  }, 30_000);

  it("hides system settings and search for regular members", async () => {
    renderSettings({ user: MEMBER });

    expect(await screen.findByRole("button", { name: "个人设置" }, LAZY_TIMEOUT)).toBeInTheDocument();
    expect(await screen.findByRole("button", { name: "桌面客户端" }, LAZY_TIMEOUT)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "系统设置" })).not.toBeInTheDocument();
    expect(screen.queryByLabelText("搜索设置")).not.toBeInTheDocument();
  });

  it("discards an actor response that arrives after the server session is reset", async () => {
    const { useAuthStore } = await import("@/store/auth-store");
    let resolveActor!: (response: ProxyResponse) => void;
    const pendingActor = new Promise<ProxyResponse>((resolve) => { resolveActor = resolve; });
    const { request, unmount } = renderSettings({ user: MEMBER });
    const reply = request.getMockImplementation()!;
    request.mockImplementation((req) =>
      req.path === "/api/auth/actor" ? pendingActor : reply(req),
    );
    const actorRequest = await waitFor(() => {
      const call = request.mock.calls.find(([req]) => req.path === "/api/auth/actor");
      expect(call).toBeDefined();
      return call![0];
    }, LAZY_TIMEOUT);
    const fetchActor = useAuthStore.getState().fetchActor();

    unmount();
    resetDesktopWebSettingsIfLoaded();
    resolveActor(await reply(actorRequest));
    await fetchActor;

    expect(useAuthStore.getState()).toMatchObject({ user: null, actor: null, actorState: "anonymous" });
  });

  it("bridges the Web theme control to desktop preferences", async () => {
    const onUpdatePreferences = vi.fn();
    renderSettings({ onUpdatePreferences });

    // 界面主题三元组由 next-themes 适配层驱动，回写桌面 preferences.themeMode
    fireEvent.click(await screen.findByRole("button", { name: "深色" }, LAZY_TIMEOUT));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ themeMode: "dark" });
    fireEvent.click(screen.getByRole("button", { name: "跟随系统" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ themeMode: "system" });
  });

  it("exposes every desktop-only preference and writes them back", async () => {
    const onUpdatePreferences = vi.fn();
    renderSettings({ onUpdatePreferences });

    await expandSection("桌面客户端");
    fireEvent.click(await screen.findByRole("button", { name: "桌面与对话偏好" }, LAZY_TIMEOUT));

    expect(await screen.findByRole("heading", { name: "桌面与对话偏好" }, LAZY_TIMEOUT)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("switch", { name: "同步服务端品牌色" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ syncServerBrand: false });

    fireEvent.click(screen.getByRole("button", { name: "Ctrl/Cmd + Enter" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ sendKeyMode: "ctrl_enter" });

    fireEvent.click(screen.getByRole("switch", { name: "桌面完成通知" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ desktopNotifications: false });

    fireEvent.click(screen.getByRole("switch", { name: "关闭窗口时最小化到托盘" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ closeToTray: false });

    fireEvent.click(screen.getByRole("switch", { name: "新对话默认深度思考" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ defaultReasoningEnabled: false });

    fireEvent.click(screen.getByRole("switch", { name: "默认展开思维链" }));
    // 默认 false，点击后变 true
    expect(onUpdatePreferences).toHaveBeenCalledWith({ defaultCotExpanded: true });

    fireEvent.click(screen.getByRole("switch", { name: "新对话默认联网搜索" }));
    // 默认 false，点击后变 true
    expect(onUpdatePreferences).toHaveBeenCalledWith({ defaultWebSearchEnabled: true });

    fireEvent.click(screen.getByRole("switch", { name: "启动时自动检查更新" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ autoCheckUpdates: false });
  });

  it("shows server and account details and routes server manager / logout", async () => {
    const onOpenServers = vi.fn();
    const onLogout = vi.fn();
    const onCheckForUpdates = vi.fn();
    renderSettings({ onOpenServers, onLogout, onCheckForUpdates });

    await expandSection("桌面客户端");
    fireEvent.click(await screen.findByRole("button", { name: "服务器与账号" }, LAZY_TIMEOUT));

    expect(await screen.findByRole("heading", { name: "服务器与账号" }, LAZY_TIMEOUT)).toBeInTheDocument();
    expect(screen.getByText("alice")).toBeInTheDocument();
    expect(screen.getByText("管理员")).toBeInTheDocument();
    expect(screen.getAllByText("https://chat.example.com").length).toBeGreaterThan(0);
    // 服务端版本来自 desktop apiClient 的 app-info
    await waitFor(() => expect(screen.getByText("2.3.0")).toBeInTheDocument());
    expect(screen.getByText("1.0.0")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "检查更新" }));
    expect(onCheckForUpdates).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "管理或切换服务器" }));
    expect(onOpenServers).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "退出当前账号" }));
    const confirm = await screen.findByRole("dialog", { name: "退出当前账号" });
    fireEvent.click(within(confirm).getByRole("button", { name: "退出" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it("builds share links from the desktop server endpoint instead of file:// null", async () => {
    const { openExternal } = renderSettings();

    await expandSection("个人设置");
    fireEvent.click(await screen.findByRole("button", { name: "分享管理" }, LAZY_TIMEOUT));

    const openShare = await screen.findByRole("link", { name: /share-token-7|被分享的对话|打开分享/ }, LAZY_TIMEOUT);
    expect(openShare.getAttribute("href")).toBe("https://chat.example.com/share/share-token-7");
    expect(openShare.getAttribute("href")).not.toContain("null");

    fireEvent.click(openShare);
    expect(openExternal).toHaveBeenCalledWith("https://chat.example.com/share/share-token-7");
  });

  it("opens the logs leaf when the initial leaf is a system page", async () => {
    renderSettings({ initialLeaf: "logs-audit" });

    // 系统叶子：初始分区应落到 system，导航项可展开并指向 logs-audit
    expect(await screen.findByRole("button", { name: "系统设置" }, LAZY_TIMEOUT)).toBeInTheDocument();
    const leaf = await screen.findByRole("button", { name: "日志与审计" }, LAZY_TIMEOUT);
    expect(leaf).toHaveAttribute("aria-current", "page");
  });

  it("closes on backdrop, close button and Escape, but never from inside clicks", async () => {
    const { container, onBack } = renderSettings();
    await screen.findByRole("button", { name: "个人设置" });

    fireEvent.mouseDown(screen.getByRole("dialog", { name: "设置与偏好" }));
    expect(onBack).not.toHaveBeenCalled();

    fireEvent.mouseDown(container.querySelector(".settings-modal-backdrop")!);
    expect(onBack).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "关闭设置" }));
    expect(onBack).toHaveBeenCalledTimes(2);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(3);
  });

  it("blocks Escape and backdrop while suspended or while a child overlay is open", async () => {
    const { container, onBack } = renderSettings({ suspended: true });
    await screen.findByRole("button", { name: "个人设置" });

    fireEvent.mouseDown(container.querySelector(".settings-modal-backdrop")!);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onBack).not.toHaveBeenCalled();
  });

  it("lets the logout confirmation consume Escape without closing settings", async () => {
    const onBack = vi.fn();
    renderSettings({ onBack });

    await expandSection("桌面客户端");
    fireEvent.click(await screen.findByRole("button", { name: "服务器与账号" }));
    fireEvent.click(await screen.findByRole("button", { name: "退出当前账号" }));

    expect(await screen.findByRole("dialog", { name: "退出当前账号" })).toBeInTheDocument();
    const onBackCallsBefore = onBack.mock.calls.length;
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "退出当前账号" })).not.toBeInTheDocument(),
    );
    expect(onBack.mock.calls.length).toBe(onBackCallsBefore);
    expect(screen.getByRole("dialog", { name: "设置与偏好" })).toBeInTheDocument();
  });

  it("treats an open Radix overlay as a reason not to close settings", async () => {
    const { container, onBack } = renderSettings();
    await screen.findByRole("button", { name: "个人设置" });

    const popper = document.createElement("div");
    popper.setAttribute("data-radix-popper-content-wrapper", "");
    document.body.appendChild(popper);
    try {
      fireEvent.keyDown(window, { key: "Escape" });
      fireEvent.mouseDown(container.querySelector(".settings-modal-backdrop")!);
      expect(onBack).not.toHaveBeenCalled();
    } finally {
      popper.remove();
    }
  });
});
