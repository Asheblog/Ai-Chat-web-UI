import { contextBridge, ipcRenderer } from "electron";
import { IPC_CHANNELS, type DesktopBridge } from "../shared/ipc-contract";

function subscribe<T>(channel: string, cb: (payload: T) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, payload: T) => {
    cb(payload);
  };
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const bridge: DesktopBridge = {
  app: {
    getInfo: () => ipcRenderer.invoke(IPC_CHANNELS.APP_GET_INFO),
    checkForUpdates: (options) =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_CHECK_UPDATE, options ?? { manual: false }),
    skipUpdateVersion: (version) =>
      ipcRenderer.invoke(IPC_CHANNELS.APP_SKIP_UPDATE_VERSION, version),
  },
  window: {
    setTheme: (params) => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_SET_THEME, params),
    openMoreMenu: (bounds) => ipcRenderer.invoke(IPC_CHANNELS.WINDOW_OPEN_MORE_MENU, bounds),
    onMenuState: (cb) => subscribe(IPC_CHANNELS.WINDOW_MENU_STATE, cb),
    onCommand: (cb) => subscribe(IPC_CHANNELS.WINDOW_COMMAND, cb),
    onFocus: (cb) => subscribe(IPC_CHANNELS.WINDOW_FOCUS, cb),
  },
  servers: {
    loadState: () => ipcRenderer.invoke(IPC_CHANNELS.SERVERS_LOAD_STATE),
    saveState: (profiles, activeProfileId) =>
      ipcRenderer.invoke(IPC_CHANNELS.SERVERS_SAVE_STATE, { profiles, activeProfileId }),
    probeHealth: (endpoint, options) =>
      ipcRenderer.invoke(IPC_CHANNELS.SERVERS_PROBE_HEALTH, { endpoint, options }),
  },
  preferences: {
    load: () => ipcRenderer.invoke(IPC_CHANNELS.PREFERENCES_LOAD),
    save: (prefs) => ipcRenderer.invoke(IPC_CHANNELS.PREFERENCES_SAVE, prefs),
  },
  auth: {
    hasToken: (profileId) => ipcRenderer.invoke(IPC_CHANNELS.AUTH_HAS_TOKEN, profileId),
    getCredentialStatus: (profileId) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_GET_CREDENTIAL_STATUS, profileId),
    ensureFreshSession: (profileId) =>
      ipcRenderer.invoke(IPC_CHANNELS.AUTH_ENSURE_FRESH_SESSION, profileId),
    clearToken: (profileId) => ipcRenderer.invoke(IPC_CHANNELS.AUTH_CLEAR_TOKEN, profileId),
    clearSessionCache: () => ipcRenderer.invoke(IPC_CHANNELS.AUTH_CLEAR_SESSION_CACHE),
    onUnauthorized: (cb) => subscribe(IPC_CHANNELS.AUTH_UNAUTHORIZED, cb),
  },
  api: {
    request: (req) => ipcRenderer.invoke(IPC_CHANNELS.API_REQUEST, req),
    uploadMultipart: (req) => ipcRenderer.invoke(IPC_CHANNELS.API_UPLOAD_MULTIPART, req),
    streamStart: (req) => ipcRenderer.invoke(IPC_CHANNELS.API_STREAM_START, req),
    streamAbort: (streamId) => ipcRenderer.invoke(IPC_CHANNELS.API_STREAM_ABORT, streamId),
    onStreamEvent: (cb) => subscribe(IPC_CHANNELS.API_STREAM_EVENT, cb),
    resolveMediaUrl: (profileId, rawUrl, endpoint, authEpoch) => {
      if (typeof rawUrl !== "string") return "";
      const trimmed = rawUrl.trim();
      if (!trimmed) return "";
      if (/^(?:data:|blob:|aichat-media:)/i.test(trimmed)) return trimmed;

      let resolvedUrl = trimmed;
      if (!/^https?:\/\//i.test(trimmed)) {
        if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("//")) {
          return "";
        }
        const base = typeof endpoint === "string" ? endpoint.trim().replace(/\/+$/, "") : "";
        if (!base) return "";
        resolvedUrl = trimmed.startsWith("/") ? `${base}${trimmed}` : `${base}/${trimmed}`;
      }

      const epoch = typeof authEpoch === "string" ? authEpoch.trim() : "";
      const epochSuffix = epoch ? `&authEpoch=${encodeURIComponent(epoch)}` : "";
      return `aichat-media://asset?profileId=${encodeURIComponent(profileId)}&url=${encodeURIComponent(resolvedUrl)}${epochSuffix}`;
    },
  },
  native: {
    openExternal: (url) => ipcRenderer.invoke(IPC_CHANNELS.NATIVE_OPEN_EXTERNAL, url),
    copyText: (text) => ipcRenderer.invoke(IPC_CHANNELS.NATIVE_COPY_TEXT, text),
    copyImageDataUrl: (dataUrl) =>
      ipcRenderer.invoke(IPC_CHANNELS.NATIVE_COPY_IMAGE_DATA_URL, dataUrl),
    copyRemoteImage: (req) => ipcRenderer.invoke(IPC_CHANNELS.NATIVE_COPY_REMOTE_IMAGE, req),
    pickImages: () => ipcRenderer.invoke(IPC_CHANNELS.NATIVE_PICK_IMAGES),
    pickDocuments: () => ipcRenderer.invoke(IPC_CHANNELS.NATIVE_PICK_DOCUMENTS),
    saveRemoteFile: (req) => ipcRenderer.invoke(IPC_CHANNELS.NATIVE_SAVE_REMOTE_FILE, req),
    saveDataUrl: (req) => ipcRenderer.invoke(IPC_CHANNELS.NATIVE_SAVE_DATA_URL, req),
    notify: (req) => ipcRenderer.invoke(IPC_CHANNELS.NATIVE_NOTIFY, req),
  },
};

contextBridge.exposeInMainWorld("aichatDesktop", bridge);
