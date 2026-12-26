import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  powerMonitor,
  protocol,
  safeStorage,
  screen,
  session,
  Tray,
  type IpcMainInvokeEvent,
} from "electron";
import path, { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  IPC_CHANNELS,
  type DesktopMenuCommand,
  type ProxyRequest,
  type ProxyStreamStartRequest,
  type ProxyUploadRequest,
} from "../shared/ipc-contract";
import type {
  DesktopPreferences,
  ResolvedColorScheme,
  ServerProfile,
  ThemeMode,
} from "../shared/types";
import { createApiProxy, type ApiProxy } from "./api-proxy";
import { createDesktopAppUpdater, type DesktopAppUpdater } from "./app-updater";
import {
  buildApplicationMenu,
  buildMoreMenu,
  type MenuCommandHandlers,
} from "./application-menu";
import { parseServerEndpoint, probeServerHealth } from "./connection";
import { pruneOrphanCredentials } from "./credential-retention";
import { resolveDevServerUrl } from "./dev-server";
import { createNativeActions, type NativeActions } from "./native-actions";
import {
  createDesktopStore,
  DEFAULT_DESKTOP_PREFERENCES,
  type DesktopStore,
  type WindowState,
} from "./server-store";
import { createTokenStore, type TokenStore } from "./token-store";
import {
  createDesktopTrayController,
  resolveTrayIconPath,
  shouldHideWindowOnClose,
  type DesktopTrayController,
} from "./tray";
import {
  getTitleBarOverlayOptions,
  getWindowBackgroundColor,
  getWindowChromeOptions,
  TITLEBAR_HEIGHT,
} from "./window-chrome";

protocol.registerSchemesAsPrivileged([
  {
    scheme: "aichat-media",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
    },
  },
]);

const devServerUrl = resolveDevServerUrl({
  isPackaged: app.isPackaged,
  envUrl: process.env.VITE_DEV_SERVER_URL,
});
const rendererHtmlPath = fileURLToPath(new URL("../dist-renderer/index.html", import.meta.url));
const rendererFileUrl = pathToFileURL(rendererHtmlPath).href;

function normalizeFilePathForCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isTrustedRendererUrl(frameUrl: string): boolean {
  if (typeof frameUrl !== "string" || !frameUrl) return false;
  try {
    const parsed = new URL(frameUrl);
    if (devServerUrl) {
      const expectedDev = new URL(devServerUrl);
      return parsed.origin === expectedDev.origin;
    }
    if (parsed.protocol !== "file:") return false;
    return (
      normalizeFilePathForCompare(fileURLToPath(parsed)) ===
      normalizeFilePathForCompare(rendererHtmlPath)
    );
  } catch {
    return false;
  }
}

function resolveColorScheme(mode: ThemeMode, systemDark: boolean): ResolvedColorScheme {
  if (mode === "dark") return "dark";
  if (mode === "light") return "light";
  return systemDark ? "dark" : "light";
}

let mainWindow: BrowserWindow | null = null;
let desktopStore: DesktopStore | null = null;
let tokenStore: TokenStore | null = null;
let apiProxy: ApiProxy | null = null;
let appUpdater: DesktopAppUpdater | null = null;
let nativeActions: NativeActions | null = null;
let currentScheme: ResolvedColorScheme = "light";
let menuContext: { connected: boolean; host?: string } = { connected: false };
let windowStateTimer: NodeJS.Timeout | null = null;
let lastKnownActiveProfileId: string | null = null;
let lastKnownProfileIds = new Set<string>();
let profileCacheBaselineLoaded = false;
/** 由托盘"退出"或 app.quit() 置为 true，用于区分"隐藏到托盘"与"真正退出"。 */
let isQuitting = false;
let closeToTrayEnabled = DEFAULT_DESKTOP_PREFERENCES.closeToTray;
let trayController: DesktopTrayController | null = null;

async function clearSessionCaches(): Promise<void> {
  await Promise.allSettled([
    session.defaultSession.clearCache(),
    session.fromPartition("desktop-api").clearCache(),
  ]);
}

function sendToRenderer(channel: string, ...args: unknown[]): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (mainWindow.webContents.isDestroyed()) return;
  mainWindow.webContents.send(channel, ...args);
}

/**
 * 从托盘/二次启动/激活事件唤醒主窗口：窗口已销毁时重建，最小化时先 restore，
 * macOS 还需 steal focus 才能把窗口带到前台。
 */
function showAndFocusMainWindow(): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    if (app.isReady()) {
      void createWindow();
    }
    return;
  }
  if (mainWindow.isMinimized()) {
    mainWindow.restore();
  }
  mainWindow.show();
  mainWindow.focus();
  if (process.platform === "darwin") {
    app.focus({ steal: true });
  }
}

/** 真正退出应用：置位 isQuitting 让窗口 close 处理器放行并中止流。 */
function requestAppQuit(): void {
  isQuitting = true;
  app.quit();
}

function assertTrustedSender(event: IpcMainInvokeEvent): void {
  if (!mainWindow || mainWindow.isDestroyed()) {
    throw new Error("Main window unavailable");
  }
  if (event.sender !== mainWindow.webContents) {
    throw new Error("Untrusted IPC sender webContents");
  }
  const senderFrame = event.senderFrame;
  if (
    !senderFrame ||
    senderFrame !== mainWindow.webContents.mainFrame ||
    !isTrustedRendererUrl(senderFrame.url)
  ) {
    throw new Error("Untrusted IPC sender frame");
  }
}

function handleIpc<TArgs extends unknown[], TResult>(
  channel: string,
  handler: (...args: TArgs) => Promise<TResult> | TResult,
): void {
  ipcMain.handle(channel, (event, ...args) => {
    assertTrustedSender(event);
    return handler(...(args as TArgs));
  });
}

const menuHandlers: MenuCommandHandlers = {
  sendCommand: (command: DesktopMenuCommand) => {
    sendToRenderer(IPC_CHANNELS.WINDOW_COMMAND, command);
  },
  reload: () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.reload();
    }
  },
  zoomIn: () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const next = Math.min(3, mainWindow.webContents.getZoomLevel() + 0.5);
      mainWindow.webContents.setZoomLevel(next);
    }
  },
  zoomOut: () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      const next = Math.max(-3, mainWindow.webContents.getZoomLevel() - 0.5);
      mainWindow.webContents.setZoomLevel(next);
    }
  },
  resetZoom: () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.setZoomLevel(0);
    }
  },
  toggleFullscreen: () => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setFullScreen(!mainWindow.isFullScreen());
    }
  },
};

function applyApplicationMenu(): void {
  const template = buildApplicationMenu({
    appName: app.name || "AI Chat Desktop",
    platform: process.platform,
    handlers: menuHandlers,
    connected: menuContext.connected,
  });
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  if (process.platform !== "darwin" && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.setMenuBarVisibility(false);
  }
}

async function refreshMenuContext(): Promise<void> {
  if (!desktopStore || !tokenStore) return;
  try {
    const state = await desktopStore.loadServerProfiles();
    if (!profileCacheBaselineLoaded) {
      profileCacheBaselineLoaded = true;
      lastKnownActiveProfileId = state.activeProfileId;
      lastKnownProfileIds = new Set(state.profiles.map((p) => p.id));
    }
    const activeProfile = state.activeProfileId
      ? state.profiles.find((p) => p.id === state.activeProfileId) ?? null
      : null;
    const hasToken = activeProfile ? await tokenStore.hasToken(activeProfile.id) : false;
    let host: string | undefined;
    if (activeProfile) {
      try {
        host = new URL(activeProfile.endpoint).host;
      } catch {
        host = activeProfile.endpoint;
      }
    }
    const nextConnected = Boolean(activeProfile && hasToken);
    const changed =
      menuContext.connected !== nextConnected || menuContext.host !== host;
    menuContext = { connected: nextConnected, host };
    if (changed) {
      applyApplicationMenu();
      trayController?.updateMenu(menuContext.connected);
    }
  } catch {
    // Keep existing menu context on store read error
  }
}

function captureWindowState(win: BrowserWindow): WindowState {
  const isMaximized = win.isMaximized();
  const bounds = isMaximized ? win.getNormalBounds() : win.getBounds();
  return {
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    ...(isMaximized ? { isMaximized: true } : {}),
  };
}

function persistWindowBoundsNow(win: BrowserWindow): void {
  if (windowStateTimer) {
    clearTimeout(windowStateTimer);
    windowStateTimer = null;
  }
  if (!desktopStore || win.isDestroyed()) return;
  void desktopStore.saveWindowState(captureWindowState(win));
}

function scheduleWindowBoundsPersist(win: BrowserWindow): void {
  if (windowStateTimer) {
    clearTimeout(windowStateTimer);
  }
  windowStateTimer = setTimeout(() => {
    windowStateTimer = null;
    if (!win.isDestroyed()) {
      void desktopStore?.saveWindowState(captureWindowState(win));
    }
  }, 300);
}

function openMoreMenu(bounds?: { right?: number; compact?: boolean }): void {
  if (!mainWindow || mainWindow.isDestroyed()) return;
  const [contentWidth] = mainWindow.getContentSize();
  const right = bounds?.right;
  if (typeof right !== "number" || !Number.isFinite(right) || right <= 0 || right > contentWidth) {
    return;
  }

  const host = bounds?.compact === true ? menuContext.host : undefined;
  const popup = Menu.buildFromTemplate(
    buildMoreMenu({
      handlers: menuHandlers,
      connected: menuContext.connected,
      host,
      platform: process.platform,
    }),
  );

  popup.once("menu-will-show", () => sendToRenderer(IPC_CHANNELS.WINDOW_MENU_STATE, true));
  popup.once("menu-will-close", () => sendToRenderer(IPC_CHANNELS.WINDOW_MENU_STATE, false));
  popup.popup({
    window: mainWindow,
    x: Math.max(0, Math.round(right - 240)),
    y: TITLEBAR_HEIGHT,
  });
}

async function createWindow(): Promise<void> {
  if (!desktopStore) return;
  const [preferences, windowState] = await Promise.all([
    desktopStore.loadPreferences(),
    desktopStore.loadWindowState(),
  ]);

  nativeTheme.themeSource = preferences.themeMode;
  currentScheme = resolveColorScheme(preferences.themeMode, nativeTheme.shouldUseDarkColors);
  closeToTrayEnabled = preferences.closeToTray;

  const preloadPath = fileURLToPath(new URL("./preload.cjs", import.meta.url));
  const iconPath = app.isPackaged
    ? join(process.resourcesPath, "icon.png")
    : fileURLToPath(new URL("../build/icon.png", import.meta.url));

  const chromeOptions = getWindowChromeOptions(process.platform, currentScheme);
  const window = new BrowserWindow({
    width: windowState.width,
    height: windowState.height,
    ...(typeof windowState.x === "number" && typeof windowState.y === "number"
      ? { x: windowState.x, y: windowState.y }
      : {}),
    minWidth: 420,
    minHeight: 520,
    show: false,
    title: "AI Chat",
    ...chromeOptions,
    ...(process.platform !== "darwin" ? { icon: iconPath } : {}),
    webPreferences: {
      preload: preloadPath,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
    },
  });

  mainWindow = window;
  applyApplicationMenu();

  window.webContents.on("will-navigate", (event, targetUrl) => {
    if (!isTrustedRendererUrl(targetUrl)) {
      event.preventDefault();
    }
  });
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));

  window.once("ready-to-show", () => {
    if (windowState.isMaximized) {
      window.maximize();
    }
    window.show();
  });

  window.on("focus", () => {
    sendToRenderer(IPC_CHANNELS.WINDOW_FOCUS);
  });
  window.on("resize", () => scheduleWindowBoundsPersist(window));
  window.on("move", () => scheduleWindowBoundsPersist(window));
  window.on("maximize", () => persistWindowBoundsNow(window));
  window.on("unmaximize", () => persistWindowBoundsNow(window));

  window.on("session-end", () => {
    isQuitting = true;
  });

  window.on("close", (event) => {
    persistWindowBoundsNow(window);

    const hideInsteadOfClose = shouldHideWindowOnClose({
      isQuitting,
      closeToTrayEnabled,
      trayAvailable: trayController?.isAvailable() ?? false,
    });

    if (!hideInsteadOfClose) {
      apiProxy?.abortAllStreams();
      return;
    }

    // 隐藏到托盘时故意不中止流：让后台生成继续，完成通知仍可弹出。
    event.preventDefault();
    if (window.isFullScreen()) {
      window.once("leave-full-screen", () => {
        if (!window.isDestroyed() && !isQuitting) {
          window.hide();
        }
      });
      window.setFullScreen(false);
    } else {
      window.hide();
    }
  });

  window.on("closed", () => {
    if (mainWindow === window) {
      mainWindow = null;
    }
  });

  if (devServerUrl) {
    await window.loadURL(devServerUrl);
  } else {
    await window.loadURL(rendererFileUrl);
  }
}

function registerIpcHandlers(): void {
  handleIpc(IPC_CHANNELS.APP_GET_INFO, () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
  }));

  handleIpc(
    IPC_CHANNELS.APP_CHECK_UPDATE,
    (options?: { manual?: boolean }) =>
      appUpdater!.checkForUpdates({ manual: options?.manual === true }),
  );

  handleIpc(
    IPC_CHANNELS.APP_SKIP_UPDATE_VERSION,
    (version: string | null) => appUpdater!.skipVersion(version),
  );

  handleIpc(
    IPC_CHANNELS.WINDOW_SET_THEME,
    (params: { mode?: ThemeMode; scheme?: ResolvedColorScheme }) => {
      const mode: ThemeMode =
        params?.mode === "light" || params?.mode === "dark" || params?.mode === "system"
          ? params.mode
          : "system";
      const scheme: ResolvedColorScheme =
        params?.scheme === "dark" || params?.scheme === "light"
          ? params.scheme
          : resolveColorScheme(mode, nativeTheme.shouldUseDarkColors);

      nativeTheme.themeSource = mode;
      currentScheme = scheme;

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.setBackgroundColor(getWindowBackgroundColor(scheme));
        if (process.platform === "win32" || process.platform === "linux") {
          mainWindow.setTitleBarOverlay?.(getTitleBarOverlayOptions(scheme));
        }
      }
    },
  );

  handleIpc(
    IPC_CHANNELS.WINDOW_OPEN_MORE_MENU,
    (bounds: { right: number; compact?: boolean }) => {
      openMoreMenu(bounds);
    },
  );

  handleIpc(IPC_CHANNELS.SERVERS_LOAD_STATE, async () => {
    const state = await desktopStore!.loadServerProfiles();
    profileCacheBaselineLoaded = true;
    lastKnownActiveProfileId = state.activeProfileId;
    lastKnownProfileIds = new Set(state.profiles.map((p) => p.id));
    void refreshMenuContext();
    return state;
  });

  handleIpc(
    IPC_CHANNELS.SERVERS_SAVE_STATE,
    async (payload: { profiles: ServerProfile[]; activeProfileId: string | null }) => {
      const savedState = await desktopStore!.saveServerProfiles(
        Array.isArray(payload?.profiles) ? payload.profiles : [],
        typeof payload?.activeProfileId === "string" ? payload.activeProfileId : null,
      );
      const nextIds = new Set(savedState.profiles.map((p) => p.id));
      const profileRemoved =
        profileCacheBaselineLoaded &&
        Array.from(lastKnownProfileIds).some((id) => !nextIds.has(id));
      const activeChanged =
        profileCacheBaselineLoaded && savedState.activeProfileId !== lastKnownActiveProfileId;
      profileCacheBaselineLoaded = true;
      lastKnownProfileIds = nextIds;
      lastKnownActiveProfileId = savedState.activeProfileId;

      await pruneOrphanCredentials({ tokenStore: tokenStore!, profiles: savedState.profiles });
      if (profileRemoved || activeChanged) {
        await clearSessionCaches();
      }
      await refreshMenuContext();
    },
  );

  handleIpc(
    IPC_CHANNELS.SERVERS_PROBE_HEALTH,
    async (payload: { endpoint: string; options?: { allowInsecure?: boolean } }) => {
      const endpoint = typeof payload?.endpoint === "string" ? payload.endpoint : "";
      let allowInsecure = payload?.options?.allowInsecure;

      if (allowInsecure === undefined) {
        const parsed = parseServerEndpoint(endpoint);
        if (parsed.ok && parsed.insecure) {
          const state = await desktopStore!.loadServerProfiles().catch(() => null);
          const saved = state?.profiles.find((profile) => {
            const profileParsed = parseServerEndpoint(profile.endpoint);
            return profileParsed.ok && profileParsed.endpoint === parsed.endpoint;
          });
          if (saved?.allowInsecure === true) {
            allowInsecure = true;
          }
        }
      }

      const probeSession = session.fromPartition("connection-probe");
      return probeServerHealth(endpoint, {
        fetch: (input, init) =>
          probeSession.fetch(input instanceof URL ? input.toString() : input, init),
        allowInsecure,
        confirmInsecure: async (normalizedEndpoint) => {
          const targetWindow = mainWindow && !mainWindow.isDestroyed() ? mainWindow : undefined;
          const dialogOptions: Electron.MessageBoxOptions = {
            type: "warning",
            title: "未加密的连接",
            message: "此服务器使用未加密的 HTTP 连接。",
            detail: `其他人可能在网络上读取或篡改账号凭证与对话内容。仅在你信任的网络中继续：\n${normalizedEndpoint}`,
            buttons: ["取消", "继续连接"],
            defaultId: 0,
            cancelId: 0,
            noLink: true,
          };
          const result = targetWindow
            ? await dialog.showMessageBox(targetWindow, dialogOptions)
            : await dialog.showMessageBox(dialogOptions);
          return result.response === 1;
        },
      });
    },
  );

  handleIpc(IPC_CHANNELS.PREFERENCES_LOAD, () => desktopStore!.loadPreferences());

  handleIpc(IPC_CHANNELS.PREFERENCES_SAVE, async (prefs: DesktopPreferences) => {
    const saved = await desktopStore!.savePreferences(prefs);
    closeToTrayEnabled = saved.closeToTray;
  });

  handleIpc(IPC_CHANNELS.AUTH_HAS_TOKEN, (profileId: string) => tokenStore!.hasToken(profileId));

  handleIpc(IPC_CHANNELS.AUTH_GET_CREDENTIAL_STATUS, (profileId: string) =>
    tokenStore!.getCredentialStatus(profileId),
  );

  handleIpc(IPC_CHANNELS.AUTH_ENSURE_FRESH_SESSION, (profileId: string) =>
    apiProxy!.ensureFreshSession(profileId),
  );

  handleIpc(IPC_CHANNELS.AUTH_CLEAR_TOKEN, async (profileId: string) => {
    await tokenStore!.clearToken(profileId);
    await clearSessionCaches();
    await refreshMenuContext();
  });

  handleIpc(IPC_CHANNELS.AUTH_CLEAR_SESSION_CACHE, async () => {
    await clearSessionCaches();
  });

  handleIpc(IPC_CHANNELS.API_REQUEST, (req: ProxyRequest) => apiProxy!.request(req));

  handleIpc(IPC_CHANNELS.API_UPLOAD_MULTIPART, (req: ProxyUploadRequest) =>
    apiProxy!.uploadMultipart(req),
  );

  handleIpc(IPC_CHANNELS.API_STREAM_START, (req: ProxyStreamStartRequest) =>
    apiProxy!.streamStart(req),
  );

  handleIpc(IPC_CHANNELS.API_STREAM_ABORT, (streamId: string) => {
    apiProxy!.streamAbort(streamId);
  });

  handleIpc(IPC_CHANNELS.NATIVE_OPEN_EXTERNAL, (url: string) =>
    nativeActions!.openExternal(url),
  );

  handleIpc(IPC_CHANNELS.NATIVE_COPY_TEXT, (text: string) => nativeActions!.copyText(text));

  handleIpc(IPC_CHANNELS.NATIVE_COPY_IMAGE_DATA_URL, (dataUrl: string) =>
    nativeActions!.copyImageDataUrl(dataUrl),
  );

  handleIpc(IPC_CHANNELS.NATIVE_COPY_REMOTE_IMAGE, (req: Parameters<NativeActions["copyRemoteImage"]>[0]) =>
    nativeActions!.copyRemoteImage(req),
  );

  handleIpc(IPC_CHANNELS.NATIVE_PICK_IMAGES, () => nativeActions!.pickImages());

  handleIpc(IPC_CHANNELS.NATIVE_PICK_DOCUMENTS, () => nativeActions!.pickDocuments());

  handleIpc(
    IPC_CHANNELS.NATIVE_SAVE_REMOTE_FILE,
    (req: { profileId: string; endpoint: string; url: string; suggestedName: string }) =>
      nativeActions!.saveRemoteFile(req),
  );

  handleIpc(
    IPC_CHANNELS.NATIVE_SAVE_DATA_URL,
    (req: { dataUrl: string; suggestedName: string }) => nativeActions!.saveDataUrl(req),
  );

  handleIpc(IPC_CHANNELS.NATIVE_NOTIFY, (req: { title: string; body: string }) =>
    nativeActions!.notify(req),
  );
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  if (process.platform === "win32") {
    app.setAppUserModelId("org.asheblog.aichat.desktop");
  }

  app.on("second-instance", () => {
    showAndFocusMainWindow();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") {
      app.quit();
    }
  });

  app.on("before-quit", () => {
    isQuitting = true;
    apiProxy?.abortAllStreams();
    trayController?.destroy();
  });

  app.on("activate", () => {
    showAndFocusMainWindow();
  });

  void app
    .whenReady()
    .then(async () => {
      const userDataDir = app.getPath("userData");
      desktopStore = createDesktopStore({
        userDataDir,
        getDisplays: () => screen.getAllDisplays(),
      });
      tokenStore = createTokenStore({
        filePath: join(userDataDir, "auth-tokens.json"),
        crypto: safeStorage,
      });

      const apiSession = session.fromPartition("desktop-api");
      apiProxy = createApiProxy({
        fetch: (input, init) =>
          apiSession.fetch(input instanceof URL ? input.toString() : input, init),
        tokenStore,
        getProfile: (profileId) => desktopStore!.getServerProfile(profileId),
        onUnauthorized: (event) => {
          if (event.cleared !== false) {
            void clearSessionCaches();
          }
          sendToRenderer(IPC_CHANNELS.AUTH_UNAUTHORIZED, event);
          void refreshMenuContext();
        },
        onCredentialStored: () => {
          void clearSessionCaches();
          void refreshMenuContext();
        },
        onStreamEvent: (event) => {
          sendToRenderer(IPC_CHANNELS.API_STREAM_EVENT, event);
        },
        isApprovedFilePath: (filePath) => nativeActions?.isApprovedFilePath(filePath) ?? false,
      });

      nativeActions = createNativeActions({
        getWindow: () => mainWindow,
        apiProxy,
      });

      const updateSession = session.fromPartition("app-update");
      appUpdater = createDesktopAppUpdater({
        currentVersion: app.getVersion(),
        platform: process.platform,
        arch: process.arch,
        store: desktopStore,
        fetch: (input, init) =>
          updateSession.fetch(input instanceof URL ? input.toString() : input, init),
      });

      protocol.handle("aichat-media", (request) => apiProxy!.handleMediaProtocol(request));

      const refreshActiveSessionOnWake = (): void => {
        if (!desktopStore || !apiProxy) return;
        void desktopStore
          .loadServerProfiles()
          .then((state) => {
            if (state.activeProfileId) {
              return apiProxy?.ensureFreshSession(state.activeProfileId);
            }
            return undefined;
          })
          .catch(() => {
            // Silently ignore wake/unlock renewal errors.
          });
      };
      powerMonitor.on("resume", refreshActiveSessionOnWake);
      powerMonitor.on("unlock-screen", refreshActiveSessionOnWake);

      registerIpcHandlers();

      trayController = createDesktopTrayController({
        Tray,
        buildFromTemplate: (template) => Menu.buildFromTemplate(template),
        nativeImage,
        platform: process.platform,
        iconPath: resolveTrayIconPath({
          isPackaged: app.isPackaged,
          platform: process.platform,
          resourcesPath: process.resourcesPath,
          devBuildDir: fileURLToPath(new URL("../build", import.meta.url)),
        }),
        handlers: {
          showWindow: () => showAndFocusMainWindow(),
          newChat: () => {
            showAndFocusMainWindow();
            sendToRenderer(IPC_CHANNELS.WINDOW_COMMAND, "new-chat");
          },
          quitApp: () => requestAppQuit(),
        },
      });
      trayController.init();

      await refreshMenuContext();
      trayController.updateMenu(menuContext.connected);
      if (!mainWindow) {
        await createWindow();
      }
    })
    .catch((error) => {
      console.error("Failed to initialize desktop app:", error);
      app.quit();
    });
}
