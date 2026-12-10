import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { MenuItemConstructorOptions } from "electron";
import {
  buildTrayMenu,
  createDesktopTrayController,
  createTrayIcon,
  resolveTrayIconPath,
  shouldHideWindowOnClose,
  type ResizableTrayImage,
  type TrayLike,
  type TrayMenuHandlers,
} from "./tray";

const PLATFORMS = ["win32", "darwin", "linux"] as const;

function createHandlers() {
  const handlers: TrayMenuHandlers = {
    showWindow: vi.fn(),
    newChat: vi.fn(),
    quitApp: vi.fn(),
  };
  return handlers;
}

function findByLabel(
  items: MenuItemConstructorOptions[],
  label: string,
): MenuItemConstructorOptions | undefined {
  return items.find((item) => item.label === label);
}

function clickItem(items: MenuItemConstructorOptions[], label: string): void {
  const item = findByLabel(items, label);
  expect(item).toBeDefined();
  (item!.click as (() => void) | undefined)?.();
}

interface FakeImage extends ResizableTrayImage<FakeImage> {
  source: string;
  size: { width: number; height: number } | null;
}

function createFakeImage(source: string, isEmpty = false): FakeImage {
  const image: FakeImage = {
    source,
    size: null,
    isEmpty: () => isEmpty,
    resize({ width, height }: { width: number; height: number }) {
      const resized = createFakeImage(source, isEmpty);
      resized.size = { width, height };
      return resized;
    },
  };
  return image;
}

function createFakeNativeImage(options?: { empty?: boolean }) {
  const createFromPath = vi.fn((iconPath: string) =>
    createFakeImage(iconPath, options?.empty ?? false),
  );
  return { api: { createFromPath }, createFromPath };
}

interface FakeTray extends TrayLike {
  tooltip: string | null;
  menus: MenuItemConstructorOptions[][];
  popups: MenuItemConstructorOptions[][];
  listeners: Record<string, Array<() => void>>;
  destroyed: boolean;
  destroyCalls: number;
  emit(event: string): void;
}

function createFakeTrayFactory(options?: { throwOnConstruct?: boolean }) {
  const instances: FakeTray[] = [];
  class FakeTrayCtor implements TrayLike {
    tooltip: string | null = null;
    menus: MenuItemConstructorOptions[][] = [];
    popups: MenuItemConstructorOptions[][] = [];
    listeners: Record<string, Array<() => void>> = {};
    destroyed = false;
    destroyCalls = 0;

    constructor(public readonly image: FakeImage) {
      if (options?.throwOnConstruct) {
        throw new Error("tray unavailable");
      }
      instances.push(this as unknown as FakeTray);
    }

    setToolTip(toolTip: string): void {
      this.tooltip = toolTip;
    }

    setContextMenu(menu: MenuItemConstructorOptions[]): void {
      this.menus.push(menu);
    }

    popUpContextMenu(menu: MenuItemConstructorOptions[]): void {
      this.popups.push(menu);
    }

    on(event: string, listener: () => void): this {
      (this.listeners[event] ??= []).push(listener);
      return this;
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    destroy(): void {
      this.destroyCalls += 1;
      this.destroyed = true;
    }

    emit(event: string): void {
      for (const listener of this.listeners[event] ?? []) listener();
    }
  }
  return { Tray: FakeTrayCtor, instances };
}

function createController(
  options: {
    platform?: NodeJS.Platform | string;
    iconPath?: string;
    handlers?: TrayMenuHandlers;
    throwOnConstruct?: boolean;
    emptyImage?: boolean;
  } = {},
) {
  const handlers = options.handlers ?? createHandlers();
  const trayFactory = createFakeTrayFactory({ throwOnConstruct: options.throwOnConstruct });
  const nativeImageApi = createFakeNativeImage({ empty: options.emptyImage });
  const buildFromTemplate = vi.fn((template: MenuItemConstructorOptions[]) => template);
  const logWarning = vi.fn();
  const controller = createDesktopTrayController<FakeImage>({
    Tray: trayFactory.Tray,
    buildFromTemplate,
    nativeImage: nativeImageApi.api,
    platform: options.platform ?? "win32",
    iconPath: options.iconPath ?? join("build", "icon.ico"),
    handlers,
    logWarning,
  });

  return { controller, handlers, trayFactory, nativeImageApi, buildFromTemplate, logWarning };
}

describe("resolveTrayIconPath", () => {
  it("prefers the multi-resolution .ico on win32 when packaged", () => {
    expect(
      resolveTrayIconPath({
        isPackaged: true,
        platform: "win32",
        resourcesPath: join("C:", "app", "resources"),
        devBuildDir: join("repo", "build"),
        existsSync: () => true,
      }),
    ).toBe(join("C:", "app", "resources", "icon.ico"));
  });

  it("prefers the .ico in dev builds on win32", () => {
    expect(
      resolveTrayIconPath({
        isPackaged: false,
        platform: "win32",
        resourcesPath: join("C:", "app", "resources"),
        devBuildDir: join("repo", "build"),
        existsSync: () => true,
      }),
    ).toBe(join("repo", "build", "icon.ico"));
  });

  it("falls back to icon.png on win32 when the .ico is missing", () => {
    expect(
      resolveTrayIconPath({
        isPackaged: true,
        platform: "win32",
        resourcesPath: join("C:", "app", "resources"),
        devBuildDir: join("repo", "build"),
        existsSync: () => false,
      }),
    ).toBe(join("C:", "app", "resources", "icon.png"));
  });

  it("uses icon.png on darwin and linux for packaged and dev runs", () => {
    for (const platform of ["darwin", "linux"] as const) {
      expect(
        resolveTrayIconPath({
          isPackaged: true,
          platform,
          resourcesPath: join("app", "resources"),
          devBuildDir: join("repo", "build"),
          existsSync: () => true,
        }),
      ).toBe(join("app", "resources", "icon.png"));

      expect(
        resolveTrayIconPath({
          isPackaged: false,
          platform,
          resourcesPath: join("app", "resources"),
          devBuildDir: join("repo", "build"),
          existsSync: () => true,
        }),
      ).toBe(join("repo", "build", "icon.png"));
    }
  });
});

describe("createTrayIcon", () => {
  it("keeps multi-resolution .ico untouched on win32", () => {
    const { api, createFromPath } = createFakeNativeImage();
    const iconPath = join("build", "icon.ico");
    const image = createTrayIcon(api, iconPath, "win32");

    expect(createFromPath).toHaveBeenCalledWith(iconPath);
    expect(image.size).toBeNull();
    expect(image.source).toBe(iconPath);
  });

  it("resizes .png to 16px on win32", () => {
    const { api } = createFakeNativeImage();
    const image = createTrayIcon(api, join("build", "icon.png"), "win32");
    expect(image.size).toEqual({ width: 16, height: 16 });
  });

  it("resizes to 18px on darwin and 22px on linux", () => {
    const { api } = createFakeNativeImage();
    expect(createTrayIcon(api, join("build", "icon.png"), "darwin").size).toEqual({
      width: 18,
      height: 18,
    });
    expect(createTrayIcon(api, join("build", "icon.png"), "linux").size).toEqual({
      width: 22,
      height: 22,
    });
  });

  it("returns empty images untouched instead of resizing them", () => {
    for (const platform of PLATFORMS) {
      const { api } = createFakeNativeImage({ empty: true });
      const image = createTrayIcon(api, join("build", "icon.png"), platform);
      expect(image.isEmpty()).toBe(true);
      expect(image.size).toBeNull();
    }
  });
});

describe("shouldHideWindowOnClose", () => {
  it("follows the quitting / disabled / tray-unavailable truth table", () => {
    expect(
      shouldHideWindowOnClose({ isQuitting: true, closeToTrayEnabled: true, trayAvailable: true }),
    ).toBe(false);
    expect(
      shouldHideWindowOnClose({
        isQuitting: false,
        closeToTrayEnabled: false,
        trayAvailable: true,
      }),
    ).toBe(false);
    expect(
      shouldHideWindowOnClose({
        isQuitting: false,
        closeToTrayEnabled: true,
        trayAvailable: false,
      }),
    ).toBe(false);
    expect(
      shouldHideWindowOnClose({
        isQuitting: false,
        closeToTrayEnabled: true,
        trayAvailable: true,
      }),
    ).toBe(true);
  });
});

describe("buildTrayMenu", () => {
  it("lists show window, new chat, separator and quit entries", () => {
    const items = buildTrayMenu({ connected: true, handlers: createHandlers() });
    expect(items.map((item) => item.label ?? item.type)).toEqual([
      "显示主窗口",
      "新建对话",
      "separator",
      "退出",
    ]);
  });

  it("toggles the new-chat entry by connection state", () => {
    const handlers = createHandlers();
    expect(findByLabel(buildTrayMenu({ connected: true, handlers }), "新建对话")?.enabled).toBe(
      true,
    );
    expect(findByLabel(buildTrayMenu({ connected: false, handlers }), "新建对话")?.enabled).toBe(
      false,
    );
    // Defaults to the disconnected state.
    expect(findByLabel(buildTrayMenu({ handlers }), "新建对话")?.enabled).toBe(false);
  });

  it("dispatches showWindow, newChat and quitApp clicks", () => {
    const handlers = createHandlers();
    const items = buildTrayMenu({ connected: true, handlers });

    clickItem(items, "显示主窗口");
    clickItem(items, "新建对话");
    clickItem(items, "退出");

    expect(handlers.showWindow).toHaveBeenCalledTimes(1);
    expect(handlers.newChat).toHaveBeenCalledTimes(1);
    expect(handlers.quitApp).toHaveBeenCalledTimes(1);
  });
});

describe("createDesktopTrayController", () => {
  it("initializes the tray icon, tooltip and initial menu on win32/linux", () => {
    for (const platform of ["win32", "linux"] as const) {
      const { controller, trayFactory, buildFromTemplate } = createController({ platform });
      expect(controller.init()).toBe(true);
      expect(controller.isAvailable()).toBe(true);

      const tray = trayFactory.instances[0]!;
      expect(tray.tooltip).toBe("AI Chat");
      expect(tray.menus).toHaveLength(1);
      expect(buildFromTemplate).toHaveBeenCalledTimes(1);
      expect(tray.menus[0]!.map((item) => item.label ?? item.type)).toEqual([
        "显示主窗口",
        "新建对话",
        "separator",
        "退出",
      ]);

      // Non-darwin platforms also wake the window from a plain click.
      expect(typeof tray.listeners["click"]).toBe("object");
      expect(tray.listeners["click"]).toHaveLength(1);
      expect(tray.listeners["double-click"]).toHaveLength(1);
      // Windows/Linux rely on the native context menu and never pop it up manually.
      expect(tray.listeners["right-click"]).toBeUndefined();
    }
  });

  it("wakes on a plain click on darwin without letting the context menu steal it", () => {
    const { controller, handlers, trayFactory } = createController({ platform: "darwin" });
    controller.init();

    const tray = trayFactory.instances[0]!;
    // macOS shows a menu on left click when setContextMenu is used, which swallows the click event.
    expect(tray.menus).toHaveLength(0);
    expect(tray.listeners["click"]).toHaveLength(1);
    expect(tray.listeners["double-click"]).toHaveLength(1);

    tray.emit("click");
    tray.emit("double-click");
    expect(handlers.showWindow).toHaveBeenCalledTimes(2);
  });

  it("pops up the context menu from right-click on darwin", () => {
    const { controller, trayFactory } = createController({ platform: "darwin" });
    controller.init();
    const tray = trayFactory.instances[0]!;

    expect(tray.listeners["right-click"]).toHaveLength(1);
    tray.emit("right-click");
    expect(tray.popups).toHaveLength(1);
    expect(
      (tray.popups[0] as MenuItemConstructorOptions[]).map((item) => item.label ?? item.type),
    ).toEqual(["显示主窗口", "新建对话", "separator", "退出"]);
  });

  it("pops up the latest menu after updateMenu on darwin", () => {
    const { controller, trayFactory } = createController({ platform: "darwin" });
    controller.init();
    const tray = trayFactory.instances[0]!;

    controller.updateMenu(true);
    tray.emit("right-click");
    const popped = tray.popups.at(-1) as MenuItemConstructorOptions[];
    expect(findByLabel(popped, "新建对话")?.enabled).toBe(true);
  });

  it("wakes the window on win32 click and double-click", () => {
    const { controller, handlers, trayFactory } = createController({ platform: "win32" });
    controller.init();
    const tray = trayFactory.instances[0]!;

    tray.emit("click");
    tray.emit("double-click");
    expect(handlers.showWindow).toHaveBeenCalledTimes(2);
  });

  it("is idempotent on repeated init calls", () => {
    const { controller, trayFactory, nativeImageApi } = createController();
    expect(controller.init()).toBe(true);
    expect(controller.init()).toBe(true);
    expect(trayFactory.instances).toHaveLength(1);
    expect(nativeImageApi.createFromPath).toHaveBeenCalledTimes(1);
  });

  it("rebuilds the context menu when updateMenu receives a new connection state", () => {
    const { controller, trayFactory } = createController({ platform: "linux" });
    controller.init();
    const tray = trayFactory.instances[0]!;

    controller.updateMenu(true);
    expect(tray.menus).toHaveLength(2);
    expect(findByLabel(tray.menus[1]!, "新建对话")?.enabled).toBe(true);

    controller.updateMenu(false);
    expect(tray.menus).toHaveLength(3);
    expect(findByLabel(tray.menus[2]!, "新建对话")?.enabled).toBe(false);
  });

  it("ignores updateMenu before init and after destroy", () => {
    const { controller, trayFactory, buildFromTemplate } = createController();
    controller.updateMenu(true);
    expect(buildFromTemplate).not.toHaveBeenCalled();

    controller.init();
    controller.destroy();
    controller.updateMenu(true);
    expect(buildFromTemplate).toHaveBeenCalledTimes(1);
    expect(trayFactory.instances[0]!.menus).toHaveLength(1);
  });

  it("fails safely when the platform has no tray support", () => {
    const { controller, handlers, trayFactory, logWarning } = createController({
      throwOnConstruct: true,
    });

    expect(controller.init()).toBe(false);
    expect(controller.isAvailable()).toBe(false);
    expect(trayFactory.instances).toHaveLength(0);
    expect(logWarning).toHaveBeenCalledTimes(1);
    expect(String(logWarning.mock.calls[0]?.[0])).toContain("system tray");

    // No menu updates or handler calls can leak out of a broken tray.
    expect(() => controller.updateMenu(true)).not.toThrow();
    expect(handlers.showWindow).not.toHaveBeenCalled();
    expect(() => controller.destroy()).not.toThrow();
  });

  it("destroys the tray once and becomes unavailable", () => {
    const { controller, trayFactory } = createController();
    controller.init();
    const tray = trayFactory.instances[0]!;

    controller.destroy();
    expect(tray.destroyCalls).toBe(1);
    expect(controller.isAvailable()).toBe(false);

    // Idempotent: a second destroy must not touch the already destroyed tray.
    controller.destroy();
    expect(tray.destroyCalls).toBe(1);

    // Re-init after destroy creates a fresh tray.
    expect(controller.init()).toBe(true);
    expect(trayFactory.instances).toHaveLength(2);
    expect(controller.isAvailable()).toBe(true);
  });
});
