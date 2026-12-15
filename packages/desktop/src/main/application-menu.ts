import type { MenuItemConstructorOptions } from "electron";
import type { DesktopMenuCommand } from "../shared/ipc-contract";

export const APP_MENU_ACCELERATORS = Object.freeze({
  newChat: "CommandOrControl+N",
  toggleSidebar: "CommandOrControl+B",
  focusSearch: "CommandOrControl+K",
  openSettings: "CommandOrControl+,",
  manageServers: "CommandOrControl+Shift+L",
  refresh: "CommandOrControl+Shift+R",
  reload: "CommandOrControl+R",
  zoomIn: "CommandOrControl+=",
  zoomOut: "CommandOrControl+-",
  resetZoom: "CommandOrControl+0",
  toggleFullscreen: "F11",
  macosFullscreen: "Control+Command+F",
});

export type MenuCommandHandlers = {
  sendCommand: (command: DesktopMenuCommand) => void;
  reload: () => void;
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
  toggleFullscreen: () => void;
};

export type BuildMoreMenuOptions = {
  handlers: MenuCommandHandlers;
  connected?: boolean;
  host?: string;
  platform?: NodeJS.Platform | string;
};

export type BuildApplicationMenuOptions = {
  appName: string;
  platform: NodeJS.Platform | string;
  handlers: MenuCommandHandlers;
  connected?: boolean;
};

const editItems = (): MenuItemConstructorOptions[] => [
  { role: "undo" },
  { role: "redo" },
  { type: "separator" },
  { role: "cut" },
  { role: "copy" },
  { role: "paste" },
  { role: "selectAll" },
];

const reloadItem = (handlers: MenuCommandHandlers): MenuItemConstructorOptions => ({
  label: "重新加载窗口",
  accelerator: APP_MENU_ACCELERATORS.reload,
  click: () => handlers.reload(),
});

const zoomItems = (handlers: MenuCommandHandlers): MenuItemConstructorOptions[] => [
  { label: "放大", accelerator: APP_MENU_ACCELERATORS.zoomIn, click: () => handlers.zoomIn() },
  { label: "缩小", accelerator: APP_MENU_ACCELERATORS.zoomOut, click: () => handlers.zoomOut() },
  {
    label: "重置缩放",
    accelerator: APP_MENU_ACCELERATORS.resetZoom,
    click: () => handlers.resetZoom(),
  },
];

const fullscreenItem = (
  platform: NodeJS.Platform | string,
  handlers: MenuCommandHandlers,
): MenuItemConstructorOptions =>
  platform === "darwin"
    ? {
        label: "切换全屏",
        accelerator: APP_MENU_ACCELERATORS.macosFullscreen,
        role: "togglefullscreen",
      }
    : {
        label: "切换全屏",
        accelerator: APP_MENU_ACCELERATORS.toggleFullscreen,
        click: () => handlers.toggleFullscreen(),
      };

function truncateHostLabel(host: string): string {
  if (host.length <= 32) return host;
  return `${host.slice(0, 15)}…${host.slice(-16)}`;
}

export function buildMoreMenu({
  handlers,
  connected = false,
  host,
  platform = "win32",
}: BuildMoreMenuOptions): MenuItemConstructorOptions[] {
  const hostLabel = host?.trim() ? truncateHostLabel(host.trim()) : undefined;

  return [
    ...(hostLabel
      ? ([
          { label: `当前服务器：${hostLabel}`, enabled: false },
          { type: "separator" },
        ] satisfies MenuItemConstructorOptions[])
      : []),
    {
      label: "新建对话",
      accelerator: APP_MENU_ACCELERATORS.newChat,
      enabled: connected,
      click: () => handlers.sendCommand("new-chat"),
    },
    {
      label: "切换侧边栏",
      accelerator: APP_MENU_ACCELERATORS.toggleSidebar,
      enabled: connected,
      click: () => handlers.sendCommand("toggle-sidebar"),
    },
    {
      label: "搜索对话",
      accelerator: APP_MENU_ACCELERATORS.focusSearch,
      enabled: connected,
      click: () => handlers.sendCommand("focus-search"),
    },
    {
      label: "刷新数据",
      accelerator: APP_MENU_ACCELERATORS.refresh,
      enabled: connected,
      click: () => handlers.sendCommand("refresh"),
    },
    { type: "separator" },
    {
      label: connected ? "管理服务器…" : "连接服务器…",
      accelerator: APP_MENU_ACCELERATORS.manageServers,
      click: () => handlers.sendCommand("manage-servers"),
    },
    {
      label: "设置…",
      accelerator: APP_MENU_ACCELERATORS.openSettings,
      click: () => handlers.sendCommand("open-settings"),
    },
    {
      label: "检查更新…",
      click: () => handlers.sendCommand("check-updates"),
    },
    { type: "separator" },
    reloadItem(handlers),
    { label: "页面缩放", submenu: zoomItems(handlers) },
    fullscreenItem(platform, handlers),
    { label: "编辑", submenu: editItems() },
  ];
}

export function buildApplicationMenu({
  appName,
  platform,
  handlers,
  connected = false,
}: BuildApplicationMenuOptions): MenuItemConstructorOptions[] {
  if (platform !== "darwin") {
    return [
      {
        label: "更多",
        submenu: buildMoreMenu({ handlers, connected, platform }),
      },
    ];
  }

  return [
    {
      label: appName,
      submenu: [
        { role: "about" },
        { type: "separator" },
        {
          label: "设置…",
          accelerator: APP_MENU_ACCELERATORS.openSettings,
          click: () => handlers.sendCommand("open-settings"),
        },
        {
          label: "检查更新…",
          click: () => handlers.sendCommand("check-updates"),
        },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide" },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit" },
      ],
    },
    {
      label: "文件",
      submenu: [
        {
          label: "新建对话",
          accelerator: APP_MENU_ACCELERATORS.newChat,
          enabled: connected,
          click: () => handlers.sendCommand("new-chat"),
        },
        {
          label: "搜索对话",
          accelerator: APP_MENU_ACCELERATORS.focusSearch,
          enabled: connected,
          click: () => handlers.sendCommand("focus-search"),
        },
        { type: "separator" },
        {
          label: connected ? "管理服务器…" : "连接服务器…",
          accelerator: APP_MENU_ACCELERATORS.manageServers,
          click: () => handlers.sendCommand("manage-servers"),
        },
      ],
    },
    {
      label: "编辑",
      submenu: editItems(),
    },
    {
      label: "视图",
      submenu: [
        {
          label: "切换侧边栏",
          accelerator: APP_MENU_ACCELERATORS.toggleSidebar,
          enabled: connected,
          click: () => handlers.sendCommand("toggle-sidebar"),
        },
        {
          label: "刷新数据",
          accelerator: APP_MENU_ACCELERATORS.refresh,
          enabled: connected,
          click: () => handlers.sendCommand("refresh"),
        },
        { type: "separator" },
        reloadItem(handlers),
        { type: "separator" },
        ...zoomItems(handlers),
        { type: "separator" },
        fullscreenItem(platform, handlers),
      ],
    },
    {
      label: "窗口",
      role: "windowMenu",
    },
  ];
}
