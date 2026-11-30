import { app, BrowserWindow } from "electron";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

let mainWindow: BrowserWindow | null = null;

function createWindow(): void {
  const preloadPath = fileURLToPath(new URL("./preload.cjs", import.meta.url));
  const iconPath = app.isPackaged
    ? join(process.resourcesPath, "icon.png")
    : fileURLToPath(new URL("../build/icon.png", import.meta.url));

  const window = new BrowserWindow({
    width: 1120,
    height: 760,
    minWidth: 420,
    minHeight: 520,
    show: false,
    title: "AI Chat",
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
  window.once("ready-to-show", () => window.show());
  window.on("closed", () => {
    if (mainWindow === window) mainWindow = null;
  });

  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (devUrl) {
    void window.loadURL(devUrl);
  } else {
    const rendererHtml = fileURLToPath(new URL("../dist-renderer/index.html", import.meta.url));
    void window.loadFile(rendererHtml);
  }
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  if (process.platform === "win32") {
    app.setAppUserModelId("org.asheblog.aichat.desktop");
  }

  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.on("window-all-closed", () => {
    if (process.platform !== "darwin") app.quit();
  });

  app.on("activate", () => {
    if (!mainWindow && app.isReady()) createWindow();
  });

  void app.whenReady().then(() => {
    if (!mainWindow) createWindow();
  });
}
