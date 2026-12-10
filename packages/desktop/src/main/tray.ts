import { existsSync as fsExistsSync } from "node:fs";
import { join } from "node:path";
import type { MenuItemConstructorOptions } from "electron";

/** 关闭窗口时是否隐藏到托盘所需的全部输入。 */
export type ShouldHideWindowOnCloseOptions = {
  isQuitting: boolean;
  closeToTrayEnabled: boolean;
  trayAvailable: boolean;
};

/** 托盘右键菜单可触发的动作，与窗口/应用生命周期解耦，便于单测注入。 */
export type TrayMenuHandlers = {
  showWindow: () => void;
  newChat: () => void;
  quitApp: () => void;
};

export type BuildTrayMenuOptions = {
  connected?: boolean;
  handlers: TrayMenuHandlers;
};

export type TrayIconPathOptions = {
  isPackaged: boolean;
  platform: NodeJS.Platform | string;
  resourcesPath: string;
  devBuildDir: string;
  existsSync?: (targetPath: string) => boolean;
};

/** 原生图片能力的最小投影：只依赖 createFromPath 与 resize/isEmpty。 */
export type ResizableTrayImage<TImage> = {
  isEmpty(): boolean;
  resize(options: { width: number; height: number }): TImage;
};

export type NativeImageFactory<TImage> = {
  createFromPath(iconPath: string): TImage;
};

/** 托盘实例的最小投影，便于在 node 环境下用假对象测试生命周期。 */
export type TrayLike = {
  setToolTip(toolTip: string): void;
  setContextMenu(menu: unknown): void;
  popUpContextMenu(menu: unknown): void;
  on(event: string, listener: () => void): unknown;
  isDestroyed(): boolean;
  destroy(): void;
};

export type TrayFactory<TImage> = new (image: TImage, guid?: string) => TrayLike;

export type DesktopTrayControllerDeps<TImage> = {
  Tray: TrayFactory<TImage>;
  buildFromTemplate: (template: MenuItemConstructorOptions[]) => unknown;
  nativeImage: NativeImageFactory<TImage>;
  platform: NodeJS.Platform | string;
  iconPath: string;
  handlers: TrayMenuHandlers;
  logWarning?: (message: string, error?: unknown) => void;
};

export type DesktopTrayController = {
  init(): boolean;
  updateMenu(connected: boolean): void;
  isAvailable(): boolean;
  destroy(): void;
};

const TRAY_TOOLTIP = "AI Chat";

const TRAY_ICON_SIZE: Record<string, { width: number; height: number }> = {
  darwin: { width: 18, height: 18 },
  linux: { width: 22, height: 22 },
  win32: { width: 16, height: 16 },
};

/**
 * 解析托盘图标所在路径：Windows 优先复用多分辨率 .ico（清晰且不缩放），
 * 缺失时退回 .png；macOS / Linux 统一使用 .png。
 */
export function resolveTrayIconPath({
  isPackaged,
  platform,
  resourcesPath,
  devBuildDir,
  existsSync = fsExistsSync,
}: TrayIconPathOptions): string {
  const baseDir = isPackaged ? resourcesPath : devBuildDir;
  if (platform === "win32") {
    const icoPath = join(baseDir, "icon.ico");
    if (existsSync(icoPath)) return icoPath;
  }
  return join(baseDir, "icon.png");
}

/**
 * 按平台约定加载并缩放托盘图标：macOS 18px、Linux 22px、Windows 非 ico 退回 16px。
 * 空图标直接返回，避免对无效图片调用 resize。
 */
export function createTrayIcon<TImage extends ResizableTrayImage<TImage>>(
  nativeImageApi: NativeImageFactory<TImage>,
  iconPath: string,
  platform: NodeJS.Platform | string,
): TImage {
  const image = nativeImageApi.createFromPath(iconPath);
  if (image.isEmpty()) return image;

  // 多分辨率 .ico 由系统按 DPI 自行挑选，缩放反而会丢失清晰度。
  if (platform === "win32" && iconPath.toLowerCase().endsWith(".ico")) {
    return image;
  }

  const size = TRAY_ICON_SIZE[platform];
  if (!size) return image;
  return image.resize(size);
}

/** 关闭按钮是否应隐藏窗口：退出中 / 用户关闭该功能 / 托盘不可用时都必须真正关闭。 */
export function shouldHideWindowOnClose({
  isQuitting,
  closeToTrayEnabled,
  trayAvailable,
}: ShouldHideWindowOnCloseOptions): boolean {
  return !isQuitting && closeToTrayEnabled && trayAvailable;
}

export function buildTrayMenu({
  connected = false,
  handlers,
}: BuildTrayMenuOptions): MenuItemConstructorOptions[] {
  return [
    { label: "显示主窗口", click: () => handlers.showWindow() },
    { label: "新建对话", enabled: connected, click: () => handlers.newChat() },
    { type: "separator" },
    { label: "退出", click: () => handlers.quitApp() },
  ];
}

export function createDesktopTrayController<TImage extends ResizableTrayImage<TImage>>(
  deps: DesktopTrayControllerDeps<TImage>,
): DesktopTrayController {
  const warn =
    deps.logWarning ??
    ((message: string, error?: unknown) => {
      console.warn(message, error);
    });

  let tray: TrayLike | null = null;
  let connectedState = false;
  // macOS shows the context menu on a normal click when it is attached with
  // setContextMenu(), which would swallow the click event we use to wake the window.
  const usesNativeContextMenu = deps.platform !== "darwin";

  const isAvailable = (): boolean => Boolean(tray && !tray.isDestroyed());

  const buildMenu = (connected: boolean): unknown =>
    deps.buildFromTemplate(buildTrayMenu({ connected, handlers: deps.handlers }));

  const applyMenu = (connected: boolean): void => {
    if (!usesNativeContextMenu || !tray || tray.isDestroyed()) return;
    tray.setContextMenu(buildMenu(connected));
  };

  return {
    init() {
      if (isAvailable()) return true;

      let created: TrayLike;
      try {
        created = new deps.Tray(
          createTrayIcon(deps.nativeImage, deps.iconPath, deps.platform),
        );
      } catch (error) {
        // 平台缺少托盘支持时不要"关闭到托盘"，否则用户会关闭到一个看不见的窗口。
        tray = null;
        warn("Failed to create system tray icon; close-to-tray is disabled.", error);
        return false;
      }
      tray = created;

      created.setToolTip(TRAY_TOOLTIP);
      applyMenu(connectedState);

      created.on("click", () => deps.handlers.showWindow());
      created.on("double-click", () => deps.handlers.showWindow());
      if (!usesNativeContextMenu) {
        // macOS: the menu is only produced on demand so left click keeps waking the window.
        created.on("right-click", () => {
          if (!tray || tray.isDestroyed()) return;
          tray.popUpContextMenu(buildMenu(connectedState));
        });
      }
      return true;
    },

    updateMenu(connected) {
      connectedState = connected;
      applyMenu(connected);
    },

    isAvailable,

    destroy() {
      if (tray && !tray.isDestroyed()) {
        tray.destroy();
      }
      tray = null;
    },
  };
}
