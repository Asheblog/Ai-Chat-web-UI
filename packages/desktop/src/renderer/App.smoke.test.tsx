// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridge, ProxyRequest, ProxyResponse } from "../shared/ipc-contract";
import type { DesktopUpdateCheckResponse, DesktopUser, ServerProfile } from "../shared/types";
import { App } from "./App";
import { DEFAULT_DESKTOP_PREFERENCES } from "./domain/preferences";
import { applyThemeToDocument, createTheme } from "./domain/theme";
import { resetDesktopWebSettingsIfLoaded } from "./web-settings/runtime-context";

let originalMatchMedia: typeof window.matchMedia | undefined;

function installMatchMedia() {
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
}

/** 懒加载 Web 设置闭包首次转换较慢，等待类断言需要放宽超时。 */
const LAZY_TIMEOUT = { timeout: 20_000 };

afterEach(() => {
  cleanup();
  resetDesktopWebSettingsIfLoaded();
  delete (window as { aichatDesktop?: DesktopBridge }).aichatDesktop;
  if (originalMatchMedia) {
    window.matchMedia = originalMatchMedia;
    originalMatchMedia = undefined;
  }
});

function createMockDesktopBridge(overrides: Partial<DesktopBridge> = {}): DesktopBridge {
  return {
    app: {
      getInfo: vi.fn().mockResolvedValue({ version: "1.0.0", platform: "win32", arch: "x64" }),
    },
    window: {
      setTheme: vi.fn().mockResolvedValue(undefined),
      openMoreMenu: vi.fn().mockResolvedValue(undefined),
      onMenuState: vi.fn(() => () => {}),
      onCommand: vi.fn(() => () => {}),
      onFocus: vi.fn(() => () => {}),
    },
    servers: {
      loadState: vi.fn().mockResolvedValue({ profiles: [], activeProfileId: null }),
      saveState: vi.fn().mockResolvedValue(undefined),
      probeHealth: vi.fn().mockResolvedValue({ ok: true, endpoint: "https://chat.example.com" }),
    },
    preferences: {
      load: vi.fn().mockResolvedValue(DEFAULT_DESKTOP_PREFERENCES),
      save: vi.fn().mockResolvedValue(undefined),
    },
    auth: {
      hasToken: vi.fn().mockResolvedValue(false),
      getCredentialStatus: vi.fn().mockResolvedValue({ status: "missing" }),
      ensureFreshSession: vi.fn().mockResolvedValue({ status: "skipped" }),
      clearToken: vi.fn().mockResolvedValue(undefined),
      onUnauthorized: vi.fn(() => () => {}),
    },
    api: {
      request: vi.fn().mockResolvedValue({ ok: false, status: 404, message: "not found" }),
      uploadMultipart: vi.fn().mockResolvedValue({ ok: false, status: 500, message: "error" }),
      streamStart: vi.fn().mockResolvedValue({ ok: true }),
      streamAbort: vi.fn().mockResolvedValue(undefined),
      onStreamEvent: vi.fn(() => () => {}),
      resolveMediaUrl: (_profileId, rawUrl, endpoint) =>
        rawUrl.startsWith("/") ? `${endpoint}${rawUrl}` : rawUrl,
    },
    native: {
      openExternal: vi.fn().mockResolvedValue(true),
      copyText: vi.fn().mockResolvedValue(undefined),
      copyImageDataUrl: vi.fn().mockResolvedValue(true),
      copyRemoteImage: vi.fn().mockResolvedValue(true),
      pickImages: vi.fn().mockResolvedValue([]),
      pickDocuments: vi.fn().mockResolvedValue([]),
      saveRemoteFile: vi.fn().mockResolvedValue({ ok: false, cancelled: true }),
      saveDataUrl: vi.fn().mockResolvedValue({ ok: false, cancelled: true }),
      notify: vi.fn().mockResolvedValue(undefined),
    },
    ...overrides,
  };
}

const alice = { id: 1, username: "alice", role: "ADMIN" as const, status: "ACTIVE" as const };

function makeProfile(id: string, endpoint: string, brandText?: string): ServerProfile {
  return {
    id,
    name: brandText ?? endpoint,
    endpoint,
    lastConnectedAt: "2026-11-30T10:00:00.000Z",
    ...(brandText ? { brandText } : {}),
  };
}

function ok<T>(data: T) {
  return { ok: true as const, status: 200, data };
}

const NOT_FOUND = { ok: false as const, status: 404, message: "not found" };

function serversBridge(
  profiles: ServerProfile[],
  activeProfileId: string | null,
  saveState = vi.fn().mockResolvedValue(undefined),
): DesktopBridge["servers"] {
  return {
    loadState: vi.fn().mockResolvedValue({
      profiles: profiles.map((profile) => ({ ...profile })),
      activeProfileId,
    }),
    saveState,
    probeHealth: vi.fn().mockResolvedValue({ ok: true, endpoint: profiles[0]?.endpoint ?? "" }),
  } as unknown as DesktopBridge["servers"];
}

function authBridge(hasToken: boolean): DesktopBridge["auth"] {
  return {
    hasToken: vi.fn().mockResolvedValue(hasToken),
    getCredentialStatus: vi.fn().mockResolvedValue(
      hasToken ? { status: "present", hasRefreshToken: true } : { status: "missing" },
    ),
    ensureFreshSession: vi.fn().mockResolvedValue({ status: hasToken ? "fresh" : "skipped" }),
    clearToken: vi.fn().mockResolvedValue(undefined),
    onUnauthorized: vi.fn(() => () => {}),
  } as unknown as DesktopBridge["auth"];
}

function apiBridge(request: (...args: never[]) => unknown): DesktopBridge["api"] {
  return {
    request,
    uploadMultipart: vi.fn().mockResolvedValue(NOT_FOUND),
    streamStart: vi.fn().mockResolvedValue({ ok: true }),
    streamAbort: vi.fn().mockResolvedValue(undefined),
    onStreamEvent: vi.fn(() => () => {}),
    resolveMediaUrl: (_profileId: string, rawUrl: string, endpoint: string) =>
      rawUrl.startsWith("/") ? `${endpoint}${rawUrl}` : rawUrl,
  } as unknown as DesktopBridge["api"];
}

function emptySessions() {
  return {
    sessions: [],
    pagination: { page: 1, limit: 100, total: 0, totalPages: 1 },
  };
}

describe("desktop renderer smoke", () => {
  it("applies Ink & Mist light and dark tokens and renders EndpointScreen when no servers exist", async () => {
    const darkTheme = createTheme("dark");
    applyThemeToDocument(darkTheme, document);
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    expect(document.documentElement.style.getPropertyValue("--bg")).toBe("#0D0F0B");

    window.aichatDesktop = createMockDesktopBridge();

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "连接你的 AIChat 服务端" })).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "检测并连接服务端" })).toBeInTheDocument();
  });

  it("restores authenticated session and renders workspace chat", async () => {
    const profile = {
      id: "srv-1",
      name: "Demo Studio",
      endpoint: "https://chat.example.com",
      lastConnectedAt: "2026-11-30T10:00:00.000Z",
      brandText: "Demo Studio",
    };

    const request = vi.fn().mockImplementation(async (req: { path: string }) => {
      if (req.path === "/api/settings/branding") {
        return { ok: true, status: 200, data: { brand_text: "Demo Studio" } };
      }
      if (req.path === "/api/auth/me") {
        return {
          ok: true,
          status: 200,
          data: { id: 1, username: "alice", role: "ADMIN", status: "ACTIVE" },
        };
      }
      if (req.path.startsWith("/api/sessions?")) {
        return {
          ok: true,
          status: 200,
          data: {
            sessions: [
              {
                id: 10,
                title: "桌面端调试",
                modelRawId: "gpt-4o",
                modelLabel: "GPT-4o",
                createdAt: "2026-11-30T10:00:00.000Z",
              },
            ],
            pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
          },
        };
      }
      if (req.path === "/api/catalog/models") {
        return {
          ok: true,
          status: 200,
          data: [{ id: "gpt-4o", rawId: "gpt-4o", name: "GPT-4o", provider: "openai" }],
        };
      }
      if (req.path === "/api/settings/system") {
        return { ok: true, status: 200, data: {} };
      }
      if (req.path.includes("/messages?")) {
        return {
          ok: true,
          status: 200,
          data: { messages: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } },
        };
      }
      if (req.path.startsWith("/api/documents/session/")) {
        return { ok: true, status: 200, data: [] };
      }
      if (req.path === "/api/knowledge-bases") {
        return { ok: true, status: 200, data: [] };
      }
      if (req.path.startsWith("/api/skills/session-options")) {
        return { ok: true, status: 200, data: { items: [] } };
      }
      if (req.path.startsWith("/api/mcp/sessions/")) {
        return { ok: true, status: 200, data: [] };
      }
      return { ok: false, status: 404, message: "not found" };
    });

    window.aichatDesktop = createMockDesktopBridge({
      servers: {
        loadState: vi.fn().mockResolvedValue({
          profiles: [profile],
          activeProfileId: profile.id,
        }),
        saveState: vi.fn().mockResolvedValue(undefined),
        probeHealth: vi.fn().mockResolvedValue({ ok: true, endpoint: profile.endpoint }),
      },
      auth: {
        hasToken: vi.fn().mockResolvedValue(true),
        getCredentialStatus: vi.fn().mockResolvedValue({ status: "present", hasRefreshToken: true }),
        ensureFreshSession: vi.fn().mockResolvedValue({ status: "fresh" }),
        clearToken: vi.fn().mockResolvedValue(undefined),
        onUnauthorized: vi.fn(() => () => {}),
      },
      api: {
        request,
        uploadMultipart: vi.fn().mockResolvedValue({ ok: false, status: 500, message: "error" }),
        streamStart: vi.fn().mockResolvedValue({ ok: true }),
        streamAbort: vi.fn().mockResolvedValue(undefined),
        onStreamEvent: vi.fn(() => () => {}),
        resolveMediaUrl: (_profileId, rawUrl, endpoint) =>
          rawUrl.startsWith("/") ? `${endpoint}${rawUrl}` : rawUrl,
      },
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "桌面端调试" })).toBeInTheDocument();
    });
    expect(screen.getByPlaceholderText("给 Demo Studio 发消息…")).toBeInTheDocument();
  });

  it("登录响应不含 token：凭据留在主进程，工作台直接进入且不写 localStorage", async () => {
    const profile = makeProfile("srv-login", "https://login.example.com");
    const request = vi.fn(async (req: { path: string }) => {
      if (req.path === "/api/auth/login") {
        return ok({ user: alice, signedIn: true });
      }
      if (req.path.startsWith("/api/sessions?")) return ok(emptySessions());
      if (req.path === "/api/catalog/models") return ok([]);
      if (req.path === "/api/settings/system") return ok({});
      return NOT_FOUND;
    });
    window.aichatDesktop = createMockDesktopBridge({
      servers: serversBridge([profile], profile.id),
      auth: authBridge(false),
      api: apiBridge(request),
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "登录到工作区" })).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "安全登录" }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "欢迎使用 AIChat Desktop" })).toBeInTheDocument();
    });
    // 渲染进程不落地任何凭据（ADR 0053）。
    expect(window.localStorage.length).toBe(0);
  });

  it("切换服务器后不继承上一站的登录输入与错误", async () => {
    const first = makeProfile("srv-a", "https://a.example.com", "甲站");
    const second = makeProfile("srv-b", "https://b.example.com", "乙站");
    const request = vi.fn(async (req: { path: string; endpoint: string }) => {
      if (req.path === "/api/auth/login") {
        return { ok: false as const, status: 400, message: "用户名或密码错误。" };
      }
      if (req.path === "/api/settings/branding") {
        return ok({ brand_text: req.endpoint.includes("a.example.com") ? "甲站" : "乙站" });
      }
      return NOT_FOUND;
    });
    window.aichatDesktop = createMockDesktopBridge({
      servers: serversBridge([first, second], first.id),
      auth: authBridge(false),
      api: apiBridge(request),
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "登录到 甲站" })).toBeInTheDocument();
    });
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "alice" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "secret" } });
    fireEvent.click(screen.getByRole("button", { name: "安全登录" }));
    await waitFor(() => {
      expect(screen.getByRole("alert")).toHaveTextContent("用户名或密码错误。");
    });

    fireEvent.click(screen.getByRole("button", { name: /当前服务器：甲站，点击管理/ }));
    fireEvent.click(screen.getByRole("button", { name: /切换到服务器 乙站/ }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "登录到 乙站" })).toBeInTheDocument();
    });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("用户名")).toHaveValue("");
    expect(screen.getByLabelText("密码")).toHaveValue("");
  });

  it("旧服务器的品牌刷新晚到不得覆盖当前服务器（F7 顺序与档案隔离）", async () => {
    const first = makeProfile("srv-a", "https://a.example.com", "甲站");
    const second = makeProfile("srv-b", "https://b.example.com", "乙站");
    let resolveLateBranding: (value: unknown) => void = () => {};
    const lateBranding = new Promise((resolve) => {
      resolveLateBranding = resolve;
    });
    const request = vi.fn(async (req: { path: string; endpoint: string }) => {
      if (req.path === "/api/settings/branding") {
        if (req.endpoint.includes("a.example.com")) return lateBranding;
        return ok({ brand_text: "乙站新", brand_primary: "#123456" });
      }
      if (req.path === "/api/auth/me") return ok(alice);
      if (req.path.startsWith("/api/sessions?")) return ok(emptySessions());
      if (req.path === "/api/catalog/models") return ok([]);
      if (req.path === "/api/settings/system") return ok({});
      return NOT_FOUND;
    });
    const saveState = vi.fn().mockResolvedValue(undefined);
    window.aichatDesktop = createMockDesktopBridge({
      servers: serversBridge([first, second], first.id, saveState),
      auth: authBridge(true),
      api: apiBridge(request),
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByText("正在验证服务端与登录状态…")).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /当前服务器：甲站，点击管理/ }));
    fireEvent.click(screen.getByRole("button", { name: /切换到服务器 乙站/ }));
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /欢迎使用/ })).toBeInTheDocument();
    });

    const lastSavedProfiles = () =>
      (saveState.mock.calls.at(-1)?.[0] ?? []) as ServerProfile[];
    await waitFor(() => {
      expect(lastSavedProfiles().find((profile) => profile.id === second.id)?.brandText).toBe(
        "乙站新",
      );
    });

    const callsBeforeLateBranding = saveState.mock.calls.length;
    resolveLateBranding(ok({ brand_text: "迟到的甲站" }));
    await new Promise((resolve) => setTimeout(resolve, 80));

    expect(saveState.mock.calls.length).toBe(callsBeforeLateBranding);
    expect(lastSavedProfiles().some((profile) => profile.brandText === "迟到的甲站")).toBe(false);
  });

  it("切换服务器后工作台重新加载新档案会话，不残留旧服务器列表", async () => {
    const first = makeProfile("srv-a", "https://a.example.com", "甲站");
    const second = makeProfile("srv-b", "https://b.example.com", "乙站");
    const request = vi.fn(async (req: { path: string; endpoint: string }) => {
      const isFirstServer = req.endpoint.includes("a.example.com");
      if (req.path === "/api/settings/branding") {
        return ok({ brand_text: isFirstServer ? "甲站" : "乙站" });
      }
      if (req.path === "/api/auth/me") return ok(alice);
      if (req.path.startsWith("/api/sessions?")) {
        return ok({
          sessions: [
            {
              id: isFirstServer ? 11 : 21,
              title: isFirstServer ? "甲站会话" : "乙站会话",
              modelRawId: "gpt-4o",
              modelLabel: "GPT-4o",
              createdAt: "2026-11-30T10:00:00.000Z",
            },
          ],
          pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
        });
      }
      if (req.path === "/api/catalog/models") {
        return ok([{ id: "gpt-4o", rawId: "gpt-4o", name: "GPT-4o", provider: "openai" }]);
      }
      if (req.path === "/api/settings/system") return ok({});
      if (req.path.includes("/messages?")) {
        return ok({ messages: [], pagination: { page: 1, limit: 100, total: 0, totalPages: 1 } });
      }
      if (req.path.startsWith("/api/documents/session/")) return ok([]);
      if (req.path === "/api/knowledge-bases") return ok([]);
      if (req.path.startsWith("/api/skills/session-options")) return ok({ items: [] });
      if (req.path.startsWith("/api/mcp/sessions/")) return ok([]);
      return NOT_FOUND;
    });
    window.aichatDesktop = createMockDesktopBridge({
      servers: serversBridge([first, second], first.id),
      auth: authBridge(true),
      api: apiBridge(request),
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "甲站会话" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: /当前服务器：甲站，点击管理/ }));
    fireEvent.click(screen.getByRole("button", { name: /切换到服务器 乙站/ }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "乙站会话" })).toBeInTheDocument();
    });
    expect(screen.queryByText("甲站会话")).not.toBeInTheDocument();
  });

  it("打开设置以全屏设置页呈现：对话视图保持挂载、草稿不丢失，且叠加服务器管理弹窗时 Escape 隔离", async () => {
    installMatchMedia();
    const profile = makeProfile("srv-ws", "https://chat.example.com", "Demo Studio");
    const inactive = makeProfile("srv-other", "https://other.example.com", "备用站");
    const request = vi.fn(async (req: { path: string; rawEnvelope?: boolean }) => {
      const reply = (data: unknown) =>
        ok(req.rawEnvelope ? { success: true, data } : data);
      if (req.path === "/api/auth/me") return ok(alice);
      if (req.path === "/api/auth/actor") {
        return reply({
          actor: { type: "user", ...alice },
          user: { ...alice, createdAt: "2026-11-30T10:00:00.000Z" },
          quota: null,
        });
      }
      if (req.path === "/api/settings/branding") return ok({ brand_text: "Demo Studio" });
      if (req.path === "/api/settings/personal") {
        return reply({ personal_prompt: "简洁回答", context_enabled: true });
      }
      if (req.path === "/api/settings/system") return reply({});
      if (req.path === "/api/settings/app-info") {
        return reply({ version: "2.4.0" });
      }
      if (req.path === "/api/shares") return reply({ shares: [] });
      if (req.path.startsWith("/api/sessions?")) {
        return ok({
          sessions: [
            {
              id: 10,
              title: "桌面端流式回归",
              modelRawId: "gpt-4o",
              modelLabel: "GPT-4o",
              createdAt: "2026-11-30T10:00:00.000Z",
            },
          ],
          pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
        });
      }
      if (req.path === "/api/catalog/models") {
        return ok([{ id: "gpt-4o", rawId: "gpt-4o", name: "GPT-4o", provider: "openai" }]);
      }
      if (req.path === "/api/settings/system") return ok({});
      if (req.path.includes("/messages?")) {
        return ok({ messages: [], pagination: { page: 1, limit: 100, total: 0, totalPages: 1 } });
      }
      if (req.path.startsWith("/api/documents/session/")) return ok([]);
      if (req.path === "/api/knowledge-bases") return ok([]);
      if (req.path.startsWith("/api/skills/session-options")) return ok({ items: [] });
      if (req.path.startsWith("/api/mcp/sessions/")) return ok([]);
      return NOT_FOUND;
    });
    window.aichatDesktop = createMockDesktopBridge({
      servers: serversBridge([profile, inactive], profile.id),
      auth: authBridge(true),
      api: apiBridge(request),
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "桌面端流式回归" })).toBeInTheDocument();
    });
    const composer = screen.getByPlaceholderText("给 Demo Studio 发消息…");
    fireEvent.change(composer, { target: { value: "未发送的草稿" } });

    const opener = screen.getByTitle("设置与偏好");
    opener.focus();
    fireEvent.click(opener);
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "设置与偏好" })).toBeInTheDocument();
    });
    // 懒加载的 Web 设置宿主挂载后才有导航树
    const desktopSection = await screen.findByRole(
      "button",
      { name: "桌面客户端" },
      LAZY_TIMEOUT,
    );
    expect(opener.closest("[inert]")).not.toBeNull();
    expect(composer.closest("[inert]")).not.toBeNull();
    // 顶部侧栏开关在弹窗打开时保持可见，避免标题栏跳动。
    expect(screen.getByRole("button", { name: /会话侧栏/ })).toBeInTheDocument();
    // 对话视图仍挂载在设置弹窗之下（未被卸载，生成不会被取消）。
    expect(screen.getByPlaceholderText("给 Demo Studio 发消息…")).toHaveValue("未发送的草稿");

    // 从设置弹窗内打开多服务器管理弹窗：按 Escape 仅关闭上层服务器管理弹窗，不连带关闭设置弹窗。
    fireEvent.click(desktopSection);
    fireEvent.click(await screen.findByRole("button", { name: "服务器与账号" }, LAZY_TIMEOUT));
    const openManager = await screen.findByRole(
      "button",
      { name: "管理或切换服务器" },
      LAZY_TIMEOUT,
    );
    openManager.focus();
    fireEvent.click(openManager);
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "多服务器连接管理" })).toBeInTheDocument();
    });

    const removeServer = screen.getByRole("button", { name: "删除服务器 备用站" });
    removeServer.focus();
    fireEvent.click(removeServer);
    expect(within(screen.getByRole("dialog", { name: "移除服务器" }))
      .getByRole("button", { name: "取消" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(removeServer).toHaveFocus());
    expect(screen.getByRole("dialog", { name: "多服务器连接管理" })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "多服务器连接管理" })).not.toBeInTheDocument();
    });
    await waitFor(() => expect(openManager).toHaveFocus());
    expect(screen.getByRole("dialog", { name: "设置与偏好" })).toBeInTheDocument();

    fireEvent.click(openManager);
    fireEvent.click(screen.getByRole("button", { name: "删除服务器 备用站" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "移除服务器" })).getByRole("button", { name: "移除" }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "删除服务器 备用站" })).not.toBeInTheDocument());
    expect(window.aichatDesktop.auth.clearToken).toHaveBeenCalledWith(inactive.id);
    const { useAuthStore } = await import("@/store/auth-store");
    expect(useAuthStore.getState().user?.username).toBe("alice");
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(openManager).toHaveFocus());

    fireEvent.click(screen.getByRole("button", { name: "关闭设置" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "设置与偏好" })).not.toBeInTheDocument();
    });
    await waitFor(() => expect(opener).toHaveFocus());
    expect(screen.getByPlaceholderText("给 Demo Studio 发消息…")).toHaveValue("未发送的草稿");
  });

  it("surfaces decrypt_failed diagnostic banner on AuthScreen and RestoreFailureView on unreadable store", async () => {
    const profile = makeProfile("srv-diag", "https://diag.example.com", "诊断站");
    const request = vi.fn(async (req: { path: string }) => {
      if (req.path === "/api/settings/branding") return ok({ brand_text: "诊断站" });
      return NOT_FOUND;
    });

    window.aichatDesktop = createMockDesktopBridge({
      servers: serversBridge([profile], profile.id),
      auth: {
        hasToken: vi.fn().mockResolvedValue(false),
        getCredentialStatus: vi.fn().mockResolvedValue({ status: "decrypt_failed" }),
        ensureFreshSession: vi.fn().mockResolvedValue({ status: "skipped" }),
        clearToken: vi.fn().mockResolvedValue(undefined),
        onUnauthorized: vi.fn(() => () => {}),
      },
      api: apiBridge(request),
    });

    const { unmount } = render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("status")).toHaveTextContent("系统凭据存储无法解密已保存的登录信息");
    });
    unmount();

    // Unreadable credential file shows RestoreFailureView with Retry instead of dropping to AuthScreen
    window.aichatDesktop = createMockDesktopBridge({
      servers: serversBridge([profile], profile.id),
      auth: {
        hasToken: vi.fn().mockResolvedValue(false),
        getCredentialStatus: vi.fn().mockResolvedValue({ status: "unreadable" }),
        ensureFreshSession: vi.fn().mockResolvedValue({ status: "transient_error" }),
        clearToken: vi.fn().mockResolvedValue(undefined),
        onUnauthorized: vi.fn(() => () => {}),
      },
      api: apiBridge(request),
    });

    render(<App />);
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "无法验证登录状态" })).toBeInTheDocument();
    });
    expect(screen.getByRole("button", { name: "重试" })).toBeInTheDocument();
  });

  it("shows unauthorized reason banner on AuthScreen and calls ensureFreshSession on window focus", async () => {
    const profile = makeProfile("srv-focus", "https://focus.example.com", "聚焦站");
    const callbacks: {
      onFocus?: () => void;
      onUnauthorized?: (event: {
        profileId: string;
        cleared: boolean;
        reason?: "expired" | "revoked";
      }) => void;
    } = {};
    const ensureFreshSession = vi.fn().mockResolvedValue({ status: "fresh" });

    const request = vi.fn(async (req: { path: string }) => {
      if (req.path === "/api/settings/branding") return ok({ brand_text: "聚焦站" });
      if (req.path === "/api/auth/me") return ok(alice);
      if (req.path.startsWith("/api/sessions?")) return ok(emptySessions());
      if (req.path === "/api/catalog/models") return ok([]);
      if (req.path === "/api/settings/system") return ok({});
      return NOT_FOUND;
    });

    window.aichatDesktop = createMockDesktopBridge({
      window: {
        setTheme: vi.fn().mockResolvedValue(undefined),
        openMoreMenu: vi.fn().mockResolvedValue(undefined),
        onMenuState: vi.fn(() => () => {}),
        onCommand: vi.fn(() => () => {}),
        onFocus: vi.fn((cb) => {
          callbacks.onFocus = cb;
          return () => {};
        }),
      },
      servers: serversBridge([profile], profile.id),
      auth: {
        hasToken: vi.fn().mockResolvedValue(true),
        getCredentialStatus: vi.fn().mockResolvedValue({ status: "present", hasRefreshToken: true }),
        ensureFreshSession,
        clearToken: vi.fn().mockResolvedValue(undefined),
        onUnauthorized: vi.fn((cb) => {
          callbacks.onUnauthorized = cb as typeof callbacks.onUnauthorized;
          return () => {};
        }),
      },
      api: apiBridge(request),
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: /欢迎使用/ })).toBeInTheDocument();
    });
    expect(ensureFreshSession).toHaveBeenCalledWith(profile.id);

    act(() => {
      callbacks.onFocus?.();
    });
    await waitFor(() => {
      expect(ensureFreshSession).toHaveBeenCalledTimes(2);
    });

    act(() => {
      callbacks.onUnauthorized?.({ profileId: profile.id, cleared: true, reason: "revoked" });
    });
    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "登录到 聚焦站" })).toBeInTheDocument();
      expect(screen.getByRole("status")).toHaveTextContent("当前设备会话已被注销，请重新登录。");
    });
  });

  it("登出与切换/移除服务器时清理会话媒体缓存并隔离 aichat-media authEpoch", async () => {
    installMatchMedia();
    const first = makeProfile("srv-1", "https://one.example.com", "站点一");
    const second = makeProfile("srv-2", "https://two.example.com", "站点二");
    const clearSessionCache = vi.fn().mockResolvedValue(undefined);
    const clearToken = vi.fn().mockResolvedValue(undefined);
    const resolvedMediaUrls: string[] = [];
    const resolveMediaUrl = vi.fn((profileId: string, rawUrl: string, endpoint: string, authEpoch?: string) => {
      const target = rawUrl.startsWith("/") ? `${endpoint}${rawUrl}` : rawUrl;
      const url = `aichat-media://asset?profileId=${encodeURIComponent(profileId)}&url=${encodeURIComponent(target)}${authEpoch ? `&authEpoch=${encodeURIComponent(authEpoch)}` : ""}`;
      resolvedMediaUrls.push(url);
      return url;
    });

    let currentUser: DesktopUser = alice;
    const request = vi.fn(async (req: { path: string; rawEnvelope?: boolean }) => {
      const reply = (data: unknown) => ok(req.rawEnvelope ? { success: true, data } : data);
      if (req.path === "/api/settings/branding") return ok({ brand_text: "站点一" });
      if (req.path === "/api/auth/me") return ok(currentUser);
      if (req.path === "/api/auth/actor") {
        return reply({
          actor: { type: "user", ...currentUser },
          user: { ...currentUser, createdAt: "2026-11-30T10:00:00.000Z" },
          quota: null,
        });
      }
      if (req.path === "/api/auth/login") {
        currentUser = { id: 2, username: "bob", role: "USER", status: "ACTIVE" };
        return ok({ user: currentUser, signedIn: true });
      }
      if (req.path === "/api/auth/logout") return ok(undefined);
      if (req.path.startsWith("/api/sessions?")) {
        return ok({
          sessions: [
            {
              id: 10,
              title: "缓存测试会话",
              modelRawId: "gpt-4o",
              modelLabel: "GPT-4o",
              createdAt: "2026-11-30T10:00:00.000Z",
            },
          ],
          pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
        });
      }
      if (req.path === "/api/catalog/models") {
        return ok([{ id: "gpt-4o", rawId: "gpt-4o", name: "GPT-4o", provider: "openai" }]);
      }
      if (req.path === "/api/settings/system") return ok({});
      if (req.path.includes("/messages?")) {
        return ok({
          messages: [
            {
              id: 101,
              role: "assistant",
              content: "![chart](/chat-images/shared.png)",
              createdAt: "2026-11-30T10:00:00.000Z",
            },
          ],
          pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
        });
      }
      if (req.path.startsWith("/api/documents/session/")) return ok([]);
      if (req.path === "/api/knowledge-bases") return ok([]);
      if (req.path.startsWith("/api/skills/session-options")) return ok({ items: [] });
      if (req.path.startsWith("/api/mcp/sessions/")) return ok([]);
      return NOT_FOUND;
    });

    window.aichatDesktop = createMockDesktopBridge({
      servers: serversBridge([first, second], first.id),
      auth: {
        ...authBridge(true),
        clearToken,
        clearSessionCache,
      },
      api: {
        ...apiBridge(request),
        resolveMediaUrl,
      },
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "缓存测试会话" })).toBeInTheDocument();
    });

    const firstAccountUrls = resolvedMediaUrls.filter((u) => u.includes("shared.png"));
    expect(firstAccountUrls.length).toBeGreaterThan(0);
    expect(firstAccountUrls[0]).toMatch(/authEpoch=u1-e\d+/);

    // 打开设置并退出登录（Web 完整设置树里位于「桌面客户端 → 服务器与账号」）
    fireEvent.click(screen.getByTitle("设置与偏好"));
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "设置与偏好" })).toBeInTheDocument();
    });
    fireEvent.click(await screen.findByRole("button", { name: "桌面客户端" }, LAZY_TIMEOUT));
    fireEvent.click(await screen.findByRole("button", { name: "服务器与账号" }, LAZY_TIMEOUT));
    fireEvent.click(await screen.findByRole("button", { name: "退出当前账号" }, LAZY_TIMEOUT));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "退出当前账号" })).getByRole("button", {
        name: "退出",
      }),
    );

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "登录到 站点一" })).toBeInTheDocument();
    });
    expect(clearToken).toHaveBeenCalledWith(first.id);
    expect(clearSessionCache).toHaveBeenCalled();

    // 同站切换另一账号登录后，authEpoch 必须变更
    fireEvent.change(screen.getByLabelText("用户名"), { target: { value: "bob" } });
    fireEvent.change(screen.getByLabelText("密码"), { target: { value: "pw" } });
    fireEvent.click(screen.getByRole("button", { name: "安全登录" }));

    await waitFor(() => {
      expect(screen.getByRole("heading", { name: "缓存测试会话" })).toBeInTheDocument();
    });
    const secondAccountUrls = resolvedMediaUrls.filter((u) => u.includes("u2-e"));
    expect(secondAccountUrls.length).toBeGreaterThan(0);
    expect(secondAccountUrls[0]).not.toBe(firstAccountUrls[0]);

    // 切换服务器也会再次清理缓存
    const cacheClearCountBeforeSwitch = clearSessionCache.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: /当前服务器：站点一，点击管理/ }));
    fireEvent.click(screen.getByRole("button", { name: /切换到服务器 站点二/ }));
    await waitFor(() => {
      expect(clearSessionCache.mock.calls.length).toBeGreaterThan(cacheClearCountBeforeSwitch);
    });
  });

  it("旧服务器登出晚到时不清空当前服务器的设置账号", async () => {
    installMatchMedia();
    const first = makeProfile("srv-old", "https://old.example.com", "旧站");
    const second = makeProfile("srv-new", "https://new.example.com", "新站");
    const bob = { ...alice, id: 2, username: "bob" };
    let finishLogout!: (response: ProxyResponse) => void;
    const pendingLogout = new Promise<ProxyResponse>((resolve) => { finishLogout = resolve; });
    const request = vi.fn(async (req: ProxyRequest): Promise<ProxyResponse> => {
      const user = req.profileId === first.id ? alice : bob;
      if (req.path === "/api/auth/me") return ok(user);
      if (req.path === "/api/auth/logout") return pendingLogout;
      if (req.path === "/api/auth/actor") {
        return ok({ success: true, data: { actor: { type: "user", ...user }, user, quota: null } });
      }
      if (req.path === "/api/settings/branding") return ok({ brand_text: req.profileId === first.id ? "旧站" : "新站" });
      if (req.path === "/api/settings/system" || req.path === "/api/settings/personal") {
        return ok(req.rawEnvelope ? { success: true, data: {} } : {});
      }
      if (req.path.startsWith("/api/sessions?")) return ok(emptySessions());
      if (req.path === "/api/catalog/models") return ok([]);
      return NOT_FOUND;
    });
    window.aichatDesktop = createMockDesktopBridge({
      servers: serversBridge([first, second], first.id),
      auth: authBridge(true),
      api: apiBridge(request),
    });
    render(<App />);

    fireEvent.click(await screen.findByTitle("设置与偏好"));
    fireEvent.click(await screen.findByRole("button", { name: "桌面客户端" }, LAZY_TIMEOUT));
    fireEvent.click(await screen.findByRole("button", { name: "服务器与账号" }));
    fireEvent.click(await screen.findByRole("button", { name: "退出当前账号" }));
    fireEvent.click(within(screen.getByRole("dialog", { name: "退出当前账号" })).getByRole("button", { name: "退出" }));
    expect(request).toHaveBeenCalledWith(expect.objectContaining({ path: "/api/auth/logout", profileId: first.id }));

    fireEvent.click(screen.getByRole("button", { name: /管理或切换服务器/ }));
    fireEvent.click(screen.getByRole("button", { name: /切换到服务器 新站/ }));
    await screen.findByRole("button", { name: /当前服务器：新站，点击管理/ });
    fireEvent.click(await screen.findByTitle("设置与偏好"));
    await screen.findByRole("button", { name: "个人设置" }, LAZY_TIMEOUT);
    const { useAuthStore } = await import("@/store/auth-store");
    expect(useAuthStore.getState().user?.username).toBe("bob");

    await act(async () => { finishLogout(ok(undefined)); });
    expect(window.aichatDesktop.auth.clearToken).toHaveBeenCalledWith(first.id);
    expect(useAuthStore.getState().user?.username).toBe("bob");
  });

  it("在 Windows 启动时自动检查更新并提示升级，稍后提醒后保留标题栏新版本标识，菜单可再次触发检查", async () => {
    let commandCallback: ((cmd: string) => void) | undefined;
    const checkForUpdates = vi.fn().mockResolvedValue({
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
          releaseNotes: "- 新增 Windows 在线更新检测",
          releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v2.4.0",
          downloadUrl:
            "https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v2.4.0/aichat-desktop-2.4.0-win-x64.exe",
          assetName: "aichat-desktop-2.4.0-win-x64.exe",
          assetSize: 84_200_000,
          checksumUrl: null,
        },
      },
      skippedVersion: null,
      shouldPrompt: true,
    });

    window.aichatDesktop = createMockDesktopBridge({
      app: {
        getInfo: vi.fn().mockResolvedValue({ version: "2.3.0", platform: "win32", arch: "x64" }),
        checkForUpdates,
        skipUpdateVersion: vi.fn().mockResolvedValue({ lastCheckedAt: null, skippedVersion: "2.4.0" }),
      },
      window: {
        setTheme: vi.fn().mockResolvedValue(undefined),
        openMoreMenu: vi.fn().mockResolvedValue(undefined),
        onMenuState: vi.fn(() => () => {}),
        onCommand: vi.fn((cb) => {
          commandCallback = cb as (cmd: string) => void;
          return () => {};
        }),
        onFocus: vi.fn(() => () => {}),
      },
    });

    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "发现新版本" })).toBeInTheDocument();
    });
    expect(checkForUpdates).toHaveBeenCalledWith({ manual: false });
    expect(screen.getByText(/aichat-desktop-2\.4\.0-win-x64\.exe/)).toBeInTheDocument();

    // 稍后提醒：关闭弹窗但标题栏仍保留新版本入口
    fireEvent.click(screen.getByRole("button", { name: "稍后提醒" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "发现新版本" })).not.toBeInTheDocument();
    });
    const updatePill = screen.getByRole("button", { name: "发现新版本 v2.4.0，点击查看升级" });
    expect(updatePill).toBeInTheDocument();

    // 点击标题栏新版本入口可重新打开弹窗
    fireEvent.click(updatePill);
    await waitFor(() => {
      expect(screen.getByRole("dialog", { name: "发现新版本" })).toBeInTheDocument();
    });
    fireEvent.click(screen.getByRole("button", { name: "稍后提醒" }));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "发现新版本" })).not.toBeInTheDocument();
    });

    // 应用菜单触发手动检查
    act(() => {
      commandCallback?.("check-updates");
    });
    await waitFor(() => {
      expect(checkForUpdates).toHaveBeenCalledWith({ manual: true });
    });
  });

  it("菜单连点检查更新时只发出一个进行中的手动检查请求", async () => {
    let commandCallback: ((cmd: string) => void) | undefined;
    let finishCheck!: (value: DesktopUpdateCheckResponse) => void;
    const checkForUpdates = vi.fn(
      () =>
        new Promise<DesktopUpdateCheckResponse>((resolve) => {
          finishCheck = resolve;
        }),
    );

    window.aichatDesktop = createMockDesktopBridge({
      app: {
        getInfo: vi.fn().mockResolvedValue({ version: "2.3.0", platform: "win32", arch: "x64" }),
        checkForUpdates,
        skipUpdateVersion: vi.fn().mockResolvedValue({ lastCheckedAt: null, skippedVersion: null }),
      },
      preferences: {
        load: vi.fn().mockResolvedValue({ ...DEFAULT_DESKTOP_PREFERENCES, autoCheckUpdates: false }),
        save: vi.fn().mockResolvedValue(undefined),
      },
      window: {
        setTheme: vi.fn().mockResolvedValue(undefined),
        openMoreMenu: vi.fn().mockResolvedValue(undefined),
        onMenuState: vi.fn(() => () => {}),
        onCommand: vi.fn((cb) => {
          commandCallback = cb as (cmd: string) => void;
          return () => {};
        }),
        onFocus: vi.fn(() => () => {}),
      },
    });

    render(<App />);
    await waitFor(() => {
      expect(commandCallback).toBeDefined();
    });

    act(() => {
      commandCallback?.("check-updates");
    });
    await waitFor(() => {
      expect(screen.getByText("正在检查最新版本…")).toBeInTheDocument();
    });
    act(() => {
      commandCallback?.("check-updates");
    });
    expect(checkForUpdates).toHaveBeenCalledTimes(1);

    await act(async () => {
      finishCheck({
        checked: true,
        result: {
          status: "up-to-date",
          checkedAt: "2026-12-15T10:00:00.000Z",
          currentVersion: "2.3.0",
          latestVersion: "2.3.0",
          releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v2.3.0",
        },
        skippedVersion: null,
        shouldPrompt: false,
      });
    });
    await waitFor(() => {
      expect(screen.getByText("当前已是最新版本（v2.3.0）。")).toBeInTheDocument();
    });
  });

  it("自动检查返回已跳过版本时不显示升级弹窗或标题栏新版本标识", async () => {
    const checkForUpdates = vi.fn().mockResolvedValue({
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
          releaseNotes: "- 已跳过版本",
          releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v2.4.0",
          downloadUrl:
            "https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v2.4.0/aichat-desktop-2.4.0-win-x64.exe",
          assetName: "aichat-desktop-2.4.0-win-x64.exe",
          assetSize: 84_200_000,
          checksumUrl: null,
        },
      },
      skippedVersion: "2.4.0",
      shouldPrompt: false,
    });

    window.aichatDesktop = createMockDesktopBridge({
      app: {
        getInfo: vi.fn().mockResolvedValue({ version: "2.3.0", platform: "win32", arch: "x64" }),
        checkForUpdates,
        skipUpdateVersion: vi.fn().mockResolvedValue({ lastCheckedAt: null, skippedVersion: "2.4.0" }),
      },
    });

    render(<App />);
    await waitFor(() => {
      expect(checkForUpdates).toHaveBeenCalledWith({ manual: false });
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByRole("dialog", { name: "发现新版本" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "发现新版本 v2.4.0，点击查看升级" }),
    ).not.toBeInTheDocument();
  });

  it("在途自动检查返回前关闭自动检查开关后不展示新版本，手动检查仍可使用", async () => {
    installMatchMedia();
    const profile = makeProfile("srv-update-toggle", "https://chat.example.com", "Demo Studio");
    let finishAutoCheck!: (value: unknown) => void;
    const checkForUpdates = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishAutoCheck = resolve;
          }),
      )
      .mockResolvedValueOnce({
        checked: true,
        result: {
          status: "up-to-date",
          checkedAt: "2026-12-15T10:00:00.000Z",
          currentVersion: "2.3.0",
          latestVersion: "2.3.0",
          releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v2.3.0",
        },
        skippedVersion: null,
        shouldPrompt: false,
      });
    const savePreferences = vi.fn().mockResolvedValue(undefined);
    const request = vi.fn(async (req: { path: string; rawEnvelope?: boolean }) => {
      const reply = (data: unknown) => ok(req.rawEnvelope ? { success: true, data } : data);
      if (req.path === "/api/auth/me") return ok(alice);
      if (req.path === "/api/auth/actor") {
        return reply({
          actor: { type: "user", ...alice },
          user: { ...alice, createdAt: "2026-11-30T10:00:00.000Z" },
          quota: null,
        });
      }
      if (req.path === "/api/settings/branding") return ok({ brand_text: "Demo Studio" });
      if (req.path === "/api/settings/personal") return reply({ personal_prompt: "", context_enabled: true });
      if (req.path === "/api/settings/system") return reply({});
      if (req.path === "/api/settings/app-info") return reply({ version: "2.3.0" });
      if (req.path === "/api/shares") return reply({ shares: [] });
      if (req.path.startsWith("/api/sessions?")) {
        return ok({
          sessions: [
            {
              id: 10,
              title: "更新设置回归",
              modelRawId: "gpt-4o",
              modelLabel: "GPT-4o",
              createdAt: "2026-11-30T10:00:00.000Z",
            },
          ],
          pagination: { page: 1, limit: 100, total: 1, totalPages: 1 },
        });
      }
      if (req.path === "/api/catalog/models") {
        return ok([{ id: "gpt-4o", rawId: "gpt-4o", name: "GPT-4o", provider: "openai" }]);
      }
      if (req.path.includes("/messages?")) {
        return ok({ messages: [], pagination: { page: 1, limit: 50, total: 0, totalPages: 1 } });
      }
      if (req.path.startsWith("/api/documents/session/")) return ok([]);
      if (req.path === "/api/knowledge-bases") return ok([]);
      if (req.path.startsWith("/api/skills/session-options")) return ok({ items: [] });
      if (req.path.startsWith("/api/mcp/sessions/")) return ok([]);
      return NOT_FOUND;
    });

    window.aichatDesktop = createMockDesktopBridge({
      app: {
        getInfo: vi.fn().mockResolvedValue({ version: "2.3.0", platform: "win32", arch: "x64" }),
        checkForUpdates,
        skipUpdateVersion: vi.fn().mockResolvedValue({ lastCheckedAt: null, skippedVersion: null }),
      },
      preferences: {
        load: vi.fn().mockResolvedValue({ ...DEFAULT_DESKTOP_PREFERENCES, autoCheckUpdates: true }),
        save: savePreferences,
      },
      servers: serversBridge([profile], profile.id),
      auth: authBridge(true),
      api: apiBridge(request),
    });

    render(<App />);
    await waitFor(() => {
      expect(checkForUpdates).toHaveBeenCalledWith({ manual: false });
    });
    await screen.findByRole("heading", { name: "更新设置回归" });
    fireEvent.click(screen.getByTitle("设置与偏好"));
    fireEvent.click(await screen.findByRole("button", { name: "桌面客户端" }, LAZY_TIMEOUT));
    fireEvent.click(await screen.findByRole("button", { name: "桌面与对话偏好" }, LAZY_TIMEOUT));
    fireEvent.click(await screen.findByRole("switch", { name: "启动时自动检查更新" }, LAZY_TIMEOUT));
    await waitFor(() => {
      expect(savePreferences).toHaveBeenCalledWith(
        expect.objectContaining({ autoCheckUpdates: false }),
      );
    });

    await act(async () => {
      finishAutoCheck({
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
            releaseNotes: "- 在途自动检查",
            releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v2.4.0",
            downloadUrl:
              "https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v2.4.0/aichat-desktop-2.4.0-win-x64.exe",
            assetName: "aichat-desktop-2.4.0-win-x64.exe",
            assetSize: 84_200_000,
            checksumUrl: null,
          },
        },
        skippedVersion: null,
        shouldPrompt: true,
      });
    });

    expect(screen.queryByRole("dialog", { name: "发现新版本" })).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "发现新版本 v2.4.0，点击查看升级" }),
    ).not.toBeInTheDocument();
  });
});
