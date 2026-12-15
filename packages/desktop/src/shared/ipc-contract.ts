import type {
  BrandingInfo,
  ChatStreamChunk,
  DesktopPreferences,
  DesktopUpdateCheckResponse,
  DesktopUpdateState,
  ResolvedColorScheme,
  ServerProfile,
  ThemeMode,
} from "./types";

export type DesktopMenuCommand =
  | "new-chat"
  | "open-settings"
  | "manage-servers"
  | "toggle-sidebar"
  | "focus-search"
  | "refresh"
  | "check-updates";

/**
 * 通用 API 代理契约。登录/注册（/api/auth/login、/api/auth/register）成功响应的 `data`
 * 由主进程改写：明文 token 收进 safeStorage 凭据库，只回传其余字段加 `signedIn`；
 * 凭据路由与已认证请求都必须绑定已保存的服务器档案（ADR 0053）。
 */
export type ProxyRequest = {
  profileId: string;
  endpoint: string;
  path: string;
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  body?: unknown;
  authenticated?: boolean;
  headers?: Record<string, string>;
  allowInsecure?: boolean;
  timeoutMs?: number;
  /**
   * 原样回传 JSON 信封（不展开 `{ success, data }`）。Web 设置页共用同一套 API 客户端，
   * 需要读取完整响应体；凭据路由（登录/注册/刷新）禁止使用，避免明文令牌流出主进程。
   */
  rawEnvelope?: boolean;
  /** `binary` 时主进程返回 `Uint8Array` 与 `contentType`，供导出下载类接口使用。 */
  responseType?: "json" | "binary";
};

export type ProxyResponse<T = unknown> =
  | { ok: true; status: number; data: T; contentType?: string }
  | {
      ok: false;
      status: number | null;
      message: string;
      unauthorized?: boolean;
      code?: string;
      /** 服务端原始响应体（JSON 已解析），供前端复用原有错误解析逻辑。 */
      rawBody?: unknown;
      contentType?: string;
    };

export type AuthCredentialStatus =
  | "present"
  | "missing"
  | "decrypt_failed"
  | "unreadable"
  | "encryption_unavailable";

export type AuthCredentialStatusResult = {
  status: AuthCredentialStatus;
  hasRefreshToken?: boolean;
};

export type AuthUnauthorizedReason =
  | "expired"
  | "revoked"
  | "decrypt_failed"
  | "unauthorized";

export type AuthUnauthorizedEvent = {
  profileId: string;
  cleared: boolean;
  reason?: AuthUnauthorizedReason;
  message?: string;
};

export type EnsureFreshSessionResult = {
  status: "fresh" | "refreshed" | "skipped" | "transient_error" | "unauthorized";
  reason?: AuthUnauthorizedReason;
  message?: string;
};

export type ProxyUploadFile = {
  name: string;
  mimeType?: string;
  filePath?: string;
  base64?: string;
  bytes?: Uint8Array;
  /** 单文件字段名；缺省时回落到顶层 `fieldName` 或 `file`。 */
  fieldName?: string;
};

export type ProxyUploadRequest = {
  profileId: string;
  endpoint: string;
  path: string;
  fieldName?: string;
  /** 单文件上传（向后兼容）。 */
  file?: ProxyUploadFile;
  /** 多文件上传；与 `file` 同时存在时优先使用本字段。 */
  files?: ProxyUploadFile[];
  fields?: Record<string, string>;
  /** 需要保留重复字段名的表单键值（例如多次 `files`）。 */
  fieldEntries?: Array<[string, string]>;
  authenticated?: boolean;
  allowInsecure?: boolean;
  timeoutMs?: number;
  /** 原样回传 JSON 信封，见 `ProxyRequest.rawEnvelope`。 */
  rawEnvelope?: boolean;
};

export type ProxyStreamStartRequest = {
  streamId: string;
  profileId: string;
  endpoint: string;
  path: string;
  body: unknown;
  allowInsecure?: boolean;
};

export type ProxyStreamEvent =
  | { streamId: string; type: "line"; line: string }
  | { streamId: string; type: "chunk"; chunk: ChatStreamChunk }
  | { streamId: string; type: "end"; completed?: boolean }
  | {
      streamId: string;
      type: "error";
      status: number | null;
      message: string;
      unauthorized?: boolean;
    };

export type ProbeHealthErrorKind =
  | "invalid"
  | "insecure"
  | "certificate"
  | "not-aichat"
  | "unreachable";

export type ProbeHealthResult =
  | {
      ok: true;
      endpoint: string;
      allowInsecure?: boolean;
      branding?: BrandingInfo | null;
    }
  | {
      ok: false;
      kind: ProbeHealthErrorKind;
      message: string;
      endpoint?: string;
    };

export type PickedFile = {
  name: string;
  mimeType: string;
  sizeBytes: number;
  filePath?: string;
  base64?: string;
  width?: number | null;
  height?: number | null;
};

export type SaveFileResult =
  | { ok: true; cancelled?: false; filePath: string }
  | { ok: false; cancelled: true }
  | { ok: false; cancelled?: false; message: string };

export const IPC_CHANNELS = {
  APP_GET_INFO: "desktop:app:get-info",
  APP_CHECK_UPDATE: "desktop:app:check-update",
  APP_SKIP_UPDATE_VERSION: "desktop:app:skip-update-version",
  WINDOW_SET_THEME: "desktop:window:set-theme",
  WINDOW_OPEN_MORE_MENU: "desktop:window:open-more-menu",
  WINDOW_MENU_STATE: "desktop:window:menu-state",
  WINDOW_COMMAND: "desktop:window:command",
  WINDOW_FOCUS: "desktop:window:focus",
  SERVERS_LOAD_STATE: "desktop:servers:load-state",
  SERVERS_SAVE_STATE: "desktop:servers:save-state",
  SERVERS_PROBE_HEALTH: "desktop:servers:probe-health",
  PREFERENCES_LOAD: "desktop:preferences:load",
  PREFERENCES_SAVE: "desktop:preferences:save",
  AUTH_HAS_TOKEN: "desktop:auth:has-token",
  AUTH_GET_CREDENTIAL_STATUS: "desktop:auth:get-credential-status",
  AUTH_ENSURE_FRESH_SESSION: "desktop:auth:ensure-fresh-session",
  AUTH_CLEAR_TOKEN: "desktop:auth:clear-token",
  AUTH_CLEAR_SESSION_CACHE: "desktop:auth:clear-session-cache",
  AUTH_UNAUTHORIZED: "desktop:auth:unauthorized",
  API_REQUEST: "desktop:api:request",
  API_UPLOAD_MULTIPART: "desktop:api:upload-multipart",
  API_STREAM_START: "desktop:api:stream-start",
  API_STREAM_ABORT: "desktop:api:stream-abort",
  API_STREAM_EVENT: "desktop:api:stream-event",
  NATIVE_OPEN_EXTERNAL: "desktop:native:open-external",
  NATIVE_COPY_TEXT: "desktop:native:copy-text",
  NATIVE_COPY_IMAGE_DATA_URL: "desktop:native:copy-image-data-url",
  NATIVE_COPY_REMOTE_IMAGE: "desktop:native:copy-remote-image",
  NATIVE_PICK_IMAGES: "desktop:native:pick-images",
  NATIVE_PICK_DOCUMENTS: "desktop:native:pick-documents",
  NATIVE_SAVE_REMOTE_FILE: "desktop:native:save-remote-file",
  NATIVE_SAVE_DATA_URL: "desktop:native:save-data-url",
  NATIVE_NOTIFY: "desktop:native:notify",
} as const;

export interface DesktopBridge {
  app: {
    getInfo(): Promise<{ version: string; platform: NodeJS.Platform; arch: string }>;
    checkForUpdates?(options?: { manual?: boolean }): Promise<DesktopUpdateCheckResponse>;
    skipUpdateVersion?(version: string | null): Promise<DesktopUpdateState>;
  };
  window: {
    setTheme(params: { mode: ThemeMode; scheme: ResolvedColorScheme }): Promise<void>;
    openMoreMenu(bounds: { right: number; compact?: boolean }): Promise<void>;
    onMenuState(cb: (open: boolean) => void): () => void;
    onCommand(cb: (cmd: DesktopMenuCommand) => void): () => void;
    onFocus(cb: () => void): () => void;
  };
  servers: {
    loadState(): Promise<{ profiles: ServerProfile[]; activeProfileId: string | null }>;
    saveState(profiles: ServerProfile[], activeProfileId: string | null): Promise<void>;
    probeHealth(
      endpoint: string,
      options?: { allowInsecure?: boolean },
    ): Promise<ProbeHealthResult>;
  };
  preferences: {
    load(): Promise<DesktopPreferences>;
    save(prefs: DesktopPreferences): Promise<void>;
  };
  auth: {
    hasToken(profileId: string): Promise<boolean>;
    getCredentialStatus(profileId: string): Promise<AuthCredentialStatusResult>;
    ensureFreshSession(profileId: string): Promise<EnsureFreshSessionResult>;
    clearToken(profileId: string): Promise<void>;
    clearSessionCache?(): Promise<void>;
    onUnauthorized(cb: (event: AuthUnauthorizedEvent) => void): () => void;
  };
  api: {
    request<T>(req: ProxyRequest): Promise<ProxyResponse<T>>;
    uploadMultipart<T>(req: ProxyUploadRequest): Promise<ProxyResponse<T>>;
    streamStart(
      req: ProxyStreamStartRequest,
    ): Promise<
      | { ok: true }
      | { ok: false; status: number | null; message: string; unauthorized?: boolean; code?: string }
    >;
    streamAbort(streamId: string): Promise<void>;
    onStreamEvent(cb: (event: ProxyStreamEvent) => void): () => void;
    resolveMediaUrl(profileId: string, rawUrl: string, endpoint: string, authEpoch?: string): string;
  };
  native: {
    openExternal(url: string): Promise<boolean>;
    copyText(text: string): Promise<void>;
    copyImageDataUrl(dataUrl: string): Promise<boolean>;
    copyRemoteImage(req: { profileId: string; endpoint: string; url: string }): Promise<boolean>;
    pickImages(): Promise<PickedFile[]>;
    pickDocuments(): Promise<PickedFile[]>;
    saveRemoteFile(req: {
      profileId: string;
      endpoint: string;
      url: string;
      suggestedName: string;
    }): Promise<SaveFileResult>;
    saveDataUrl(req: { dataUrl: string; suggestedName: string }): Promise<SaveFileResult>;
    notify(req: { title: string; body: string }): Promise<void>;
  };
}

declare global {
  interface Window {
    aichatDesktop: DesktopBridge;
  }
}
