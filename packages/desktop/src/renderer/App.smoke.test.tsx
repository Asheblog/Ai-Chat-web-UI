// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopBridge } from "../shared/ipc-contract";
import { App } from "./App";
import { DEFAULT_DESKTOP_PREFERENCES } from "./domain/preferences";
import { applyThemeToDocument, createTheme } from "./domain/theme";

afterEach(() => {
  cleanup();
  delete (window as { aichatDesktop?: DesktopBridge }).aichatDesktop;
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
      setToken: vi.fn().mockResolvedValue(undefined),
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
      pickImages: vi.fn().mockResolvedValue([]),
      pickDocuments: vi.fn().mockResolvedValue([]),
      saveRemoteFile: vi.fn().mockResolvedValue({ ok: false, cancelled: true }),
      saveDataUrl: vi.fn().mockResolvedValue({ ok: false, cancelled: true }),
      notify: vi.fn().mockResolvedValue(undefined),
    },
    ...overrides,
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
        setToken: vi.fn().mockResolvedValue(undefined),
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
});
