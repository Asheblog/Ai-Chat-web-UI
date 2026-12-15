import { describe, expect, it, vi } from "vitest";
import type { DesktopMenuCommand } from "../shared/ipc-contract";
import {
  APP_MENU_ACCELERATORS,
  buildApplicationMenu,
  buildMoreMenu,
  type MenuCommandHandlers,
} from "./application-menu";

function createHandlers() {
  const sent: DesktopMenuCommand[] = [];
  const handlers: MenuCommandHandlers = {
    sendCommand: (cmd) => sent.push(cmd),
    reload: vi.fn(),
    zoomIn: vi.fn(),
    zoomOut: vi.fn(),
    resetZoom: vi.fn(),
    toggleFullscreen: vi.fn(),
  };
  return { handlers, sent };
}

describe("application-menu", () => {
  it("builds More popup menu with all desktop commands, view controls, and edit roles", () => {
    const { handlers, sent } = createHandlers();
    const items = buildMoreMenu({
      handlers,
      connected: true,
      host: "chat.example.com",
      platform: "win32",
    });

    expect(items[0]?.label).toBe("当前服务器：chat.example.com");
    expect(items[0]?.enabled).toBe(false);

    const findByLabel = (label: string) => items.find((item) => item.label === label);

    findByLabel("新建对话")?.click?.({} as never, undefined, {} as never);
    findByLabel("切换侧边栏")?.click?.({} as never, undefined, {} as never);
    findByLabel("搜索对话")?.click?.({} as never, undefined, {} as never);
    findByLabel("刷新数据")?.click?.({} as never, undefined, {} as never);
    findByLabel("管理服务器…")?.click?.({} as never, undefined, {} as never);
    findByLabel("设置…")?.click?.({} as never, undefined, {} as never);
    findByLabel("检查更新…")?.click?.({} as never, undefined, {} as never);

    expect(sent).toEqual([
      "new-chat",
      "toggle-sidebar",
      "focus-search",
      "refresh",
      "manage-servers",
      "open-settings",
      "check-updates",
    ]);

    findByLabel("重新加载窗口")?.click?.({} as never, undefined, {} as never);
    expect(handlers.reload).toHaveBeenCalledTimes(1);

    const zoomSubmenu = findByLabel("页面缩放")?.submenu as Array<{
      accelerator?: string;
      click?: () => void;
    }>;
    expect(zoomSubmenu?.map((i) => i.accelerator)).toEqual([
      APP_MENU_ACCELERATORS.zoomIn,
      APP_MENU_ACCELERATORS.zoomOut,
      APP_MENU_ACCELERATORS.resetZoom,
    ]);
    zoomSubmenu?.[0]?.click?.();
    expect(handlers.zoomIn).toHaveBeenCalledTimes(1);

    const fullscreen = findByLabel("切换全屏");
    expect(fullscreen?.accelerator).toBe("F11");
    fullscreen?.click?.({} as never, undefined, {} as never);
    expect(handlers.toggleFullscreen).toHaveBeenCalledTimes(1);

    const editSubmenu = findByLabel("编辑")?.submenu as Array<{ role?: string; type?: string }>;
    expect(editSubmenu?.map((i) => i.role ?? i.type)).toEqual([
      "undo",
      "redo",
      "separator",
      "cut",
      "copy",
      "paste",
      "selectAll",
    ]);
  });

  it("truncates overly long host names and adjusts labels when disconnected", () => {
    const { handlers } = createHandlers();
    const items = buildMoreMenu({
      handlers,
      connected: false,
      host: "very-long-subdomain.example-deployment.internal.test",
    });

    expect(items[0]?.label?.length).toBeLessThanOrEqual(42);
    const newChat = items.find((item) => item.label === "新建对话");
    expect(newChat?.enabled).toBe(false);
    expect(items.some((item) => item.label === "连接服务器…")).toBe(true);
  });

  it("builds standard macOS app, file, edit, view, and window menus", () => {
    const { handlers, sent } = createHandlers();
    const menu = buildApplicationMenu({
      appName: "AI Chat Desktop",
      platform: "darwin",
      handlers,
      connected: true,
    });

    expect(menu.map((item) => item.label)).toEqual([
      "AI Chat Desktop",
      "文件",
      "编辑",
      "视图",
      "窗口",
    ]);

    const appSubmenu = menu[0]?.submenu as Array<{ role?: string; label?: string; click?: () => void }>;
    expect(appSubmenu[0]?.role).toBe("about");
    expect(appSubmenu.at(-1)?.role).toBe("quit");
    appSubmenu.find((i) => i.label === "设置…")?.click?.();
    expect(sent).toContain("open-settings");

    const viewSubmenu = menu[3]?.submenu as Array<{ accelerator?: string; role?: string }>;
    expect(viewSubmenu.at(-1)?.accelerator).toBe("Control+Command+F");
    expect(viewSubmenu.at(-1)?.role).toBe("togglefullscreen");
    expect(menu.at(-1)?.role).toBe("windowMenu");

    const winMenu = buildApplicationMenu({
      appName: "AI Chat Desktop",
      platform: "win32",
      handlers,
      connected: true,
    });
    expect(winMenu.map((item) => item.label)).toEqual(["更多"]);
  });
});
