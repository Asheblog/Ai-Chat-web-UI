import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BrandThemeColors } from "@aichat/shared";
import type {
  DesktopPreferences,
  DesktopUpdateState,
  ReasoningEffort,
  ServerProfile,
} from "../shared/types";
import { parseServerEndpoint } from "./connection";
import { DEFAULT_FS_RETRY_DELAYS_MS, withTransientFsRetry } from "./fs-retry";

/** 服务器档案文件因 I/O 错误无法读取时抛出，避免返回空列表导致孤儿凭据误清。 */
export class ServerStoreUnavailableError extends Error {
  constructor(cause?: unknown) {
    super("Server profiles store is unreadable");
    this.name = "ServerStoreUnavailableError";
    this.cause = cause;
  }
}

export type ServerStoreFsOps = {
  mkdir: typeof mkdir;
  readFile: (filePath: string, encoding: BufferEncoding) => Promise<string>;
  rename: typeof rename;
  unlink: typeof unlink;
  writeFile: typeof writeFile;
};

const DEFAULT_SERVER_FS_OPS: ServerStoreFsOps = {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
};

export const DEFAULT_DESKTOP_PREFERENCES: DesktopPreferences = {
  themeMode: "system",
  syncServerBrand: true,
  defaultReasoningEnabled: true,
  defaultCotExpanded: false,
  defaultReasoningEffort: "unset",
  defaultWebSearchEnabled: false,
  defaultPythonToolEnabled: false,
  defaultDeepResearchEnabled: false,
  webSearchScope: "",
  sendKeyMode: "enter",
  desktopNotifications: true,
  closeToTray: true,
  autoCheckUpdates: true,
};

export const DEFAULT_UPDATE_STATE: DesktopUpdateState = {
  lastCheckedAt: null,
  skippedVersion: null,
};

export const DEFAULT_WINDOW_WIDTH = 1120;
export const DEFAULT_WINDOW_HEIGHT = 760;
export const MIN_WINDOW_WIDTH = 420;
export const MIN_WINDOW_HEIGHT = 520;

export type WindowState = {
  width: number;
  height: number;
  x?: number;
  y?: number;
  isMaximized?: boolean;
};

export type DisplayWorkArea = {
  workArea: {
    x: number;
    y: number;
    width: number;
    height: number;
  };
};

export type ServerProfilesState = {
  profiles: ServerProfile[];
  activeProfileId: string | null;
};

export type DesktopStoreOptions = {
  userDataDir: string;
  getDisplays?: () => readonly DisplayWorkArea[];
  fsOps?: Partial<ServerStoreFsOps>;
  retryDelaysMs?: readonly number[];
};

const MAX_SLUG_LENGTH = 40;

function shortHash(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(36);
}

export function buildServerProfileId(endpoint: string): string {
  const trimmed = endpoint.trim().replace(/\/+$/, "");
  let key = trimmed;
  try {
    key = new URL(trimmed).href.replace(/\/+$/, "");
  } catch {
    // Keep trimmed string if URL parsing fails
  }
  const slug = key
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, MAX_SLUG_LENGTH)
    .replace(/_+$/g, "")
    .toLowerCase();
  return `${slug || "server"}_${shortHash(key)}`;
}

export function deriveServerDisplayName(endpoint: string): string {
  try {
    const parsed = new URL(endpoint);
    return parsed.host || endpoint;
  } catch {
    return endpoint;
  }
}

export async function writeJsonAtomic(
  filePath: string,
  data: unknown,
  fsOps: ServerStoreFsOps = DEFAULT_SERVER_FS_OPS,
  retryDelaysMs: readonly number[] = DEFAULT_FS_RETRY_DELAYS_MS,
): Promise<void> {
  await fsOps.mkdir(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await fsOps.writeFile(tempPath, `${JSON.stringify(data, null, 2)}\n`, "utf8");
    await withTransientFsRetry(() => fsOps.rename(tempPath, filePath), retryDelaysMs);
  } catch (error) {
    await fsOps.unlink(tempPath).catch(() => {});
    throw error;
  }
}

type ReadJsonFileResult =
  | { status: "ok"; value: unknown }
  | { status: "enoent" }
  | { status: "corrupt"; error: unknown }
  | { status: "unreadable"; error: unknown };

async function readJsonFile(
  filePath: string,
  fsOps: ServerStoreFsOps = DEFAULT_SERVER_FS_OPS,
  retryDelaysMs: readonly number[] = DEFAULT_FS_RETRY_DELAYS_MS,
): Promise<ReadJsonFileResult> {
  let raw: string;
  try {
    raw = await withTransientFsRetry(
      () => fsOps.readFile(filePath, "utf8") as Promise<string>,
      retryDelaysMs,
    );
  } catch (error) {
    const code = (error as { code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { status: "enoent" };
    }
    return { status: "unreadable", error };
  }

  try {
    return { status: "ok", value: JSON.parse(raw) as unknown };
  } catch (error) {
    return { status: "corrupt", error };
  }
}

function normalizeReasoningEffort(value: unknown): ReasoningEffort {
  if (
    value === "low" ||
    value === "medium" ||
    value === "high" ||
    value === "max" ||
    value === "xhigh" ||
    value === "unset"
  ) {
    return value;
  }
  return DEFAULT_DESKTOP_PREFERENCES.defaultReasoningEffort;
}

export function normalizeDesktopPreferences(
  raw: Partial<DesktopPreferences> | Record<string, unknown> | null | undefined,
): DesktopPreferences {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_DESKTOP_PREFERENCES };
  }

  const record = raw as Record<string, unknown>;
  const themeMode =
    record.themeMode === "light" || record.themeMode === "dark" || record.themeMode === "system"
      ? record.themeMode
      : DEFAULT_DESKTOP_PREFERENCES.themeMode;

  return {
    themeMode,
    syncServerBrand:
      typeof record.syncServerBrand === "boolean"
        ? record.syncServerBrand
        : DEFAULT_DESKTOP_PREFERENCES.syncServerBrand,
    defaultReasoningEnabled:
      typeof record.defaultReasoningEnabled === "boolean"
        ? record.defaultReasoningEnabled
        : DEFAULT_DESKTOP_PREFERENCES.defaultReasoningEnabled,
    defaultCotExpanded:
      typeof record.defaultCotExpanded === "boolean"
        ? record.defaultCotExpanded
        : DEFAULT_DESKTOP_PREFERENCES.defaultCotExpanded,
    defaultReasoningEffort: normalizeReasoningEffort(record.defaultReasoningEffort),
    defaultWebSearchEnabled:
      typeof record.defaultWebSearchEnabled === "boolean"
        ? record.defaultWebSearchEnabled
        : DEFAULT_DESKTOP_PREFERENCES.defaultWebSearchEnabled,
    defaultPythonToolEnabled:
      typeof record.defaultPythonToolEnabled === "boolean"
        ? record.defaultPythonToolEnabled
        : DEFAULT_DESKTOP_PREFERENCES.defaultPythonToolEnabled,
    defaultDeepResearchEnabled:
      typeof record.defaultDeepResearchEnabled === "boolean"
        ? record.defaultDeepResearchEnabled
        : DEFAULT_DESKTOP_PREFERENCES.defaultDeepResearchEnabled,
    webSearchScope:
      typeof record.webSearchScope === "string"
        ? record.webSearchScope
        : DEFAULT_DESKTOP_PREFERENCES.webSearchScope,
    sendKeyMode: record.sendKeyMode === "ctrl_enter" ? "ctrl_enter" : "enter",
    desktopNotifications:
      typeof record.desktopNotifications === "boolean"
        ? record.desktopNotifications
        : DEFAULT_DESKTOP_PREFERENCES.desktopNotifications,
    closeToTray:
      typeof record.closeToTray === "boolean"
        ? record.closeToTray
        : DEFAULT_DESKTOP_PREFERENCES.closeToTray,
    autoCheckUpdates:
      typeof record.autoCheckUpdates === "boolean"
        ? record.autoCheckUpdates
        : DEFAULT_DESKTOP_PREFERENCES.autoCheckUpdates,
  };
}

export function normalizeUpdateState(
  raw: Partial<DesktopUpdateState> | Record<string, unknown> | null | undefined,
): DesktopUpdateState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_UPDATE_STATE };
  }
  const record = raw as Record<string, unknown>;
  const lastCheckedAt =
    typeof record.lastCheckedAt === "string" && record.lastCheckedAt.trim()
      ? record.lastCheckedAt.trim()
      : null;
  const skippedVersion =
    typeof record.skippedVersion === "string" && record.skippedVersion.trim()
      ? record.skippedVersion.trim().replace(/^v/i, "")
      : null;
  return { lastCheckedAt, skippedVersion };
}

function sanitizeBrandTheme(raw: unknown): BrandThemeColors | null | undefined {
  if (raw === null) return null;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const input = raw as Record<string, unknown>;
  const keys = [
    "brand_primary",
    "brand_primary_foreground",
    "brand_background",
    "brand_surface",
    "brand_foreground",
    "brand_muted_foreground",
  ] as const;

  const result: BrandThemeColors = {};
  let hasEntry = false;
  for (const key of keys) {
    const val = input[key];
    if (typeof val === "string") {
      result[key] = val;
      hasEntry = true;
    } else if (val === null) {
      result[key] = null;
      hasEntry = true;
    }
  }
  return hasEntry ? result : null;
}

function sanitizeServerProfile(raw: unknown): ServerProfile | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.id !== "string" || !item.id.trim()) return null;
  const parsed = parseServerEndpoint(item.endpoint);
  if (!parsed.ok) return null;

  const brandText =
    typeof item.brandText === "string"
      ? item.brandText
      : item.brandText === null
        ? null
        : undefined;
  const brandTheme = sanitizeBrandTheme(item.brandTheme);
  const name =
    typeof item.name === "string" && item.name.trim()
      ? item.name.trim()
      : deriveServerDisplayName(parsed.endpoint);
  const lastConnectedAt =
    typeof item.lastConnectedAt === "string" && item.lastConnectedAt.trim()
      ? item.lastConnectedAt
      : new Date().toISOString();

  return {
    id: item.id.trim(),
    name,
    endpoint: parsed.endpoint,
    lastConnectedAt,
    ...(brandText !== undefined ? { brandText } : {}),
    ...(brandTheme !== undefined ? { brandTheme } : {}),
    ...(typeof item.allowInsecure === "boolean" ? { allowInsecure: item.allowInsecure } : {}),
  };
}

function sanitizeProfilesState(raw: unknown): ServerProfilesState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { profiles: [], activeProfileId: null };
  }
  const obj = raw as Record<string, unknown>;
  const seen = new Set<string>();
  const profiles: ServerProfile[] = [];
  if (Array.isArray(obj.profiles)) {
    for (const candidate of obj.profiles) {
      const sanitized = sanitizeServerProfile(candidate);
      if (sanitized && !seen.has(sanitized.id)) {
        seen.add(sanitized.id);
        profiles.push(sanitized);
      }
    }
  }

  const rawActive = typeof obj.activeProfileId === "string" ? obj.activeProfileId.trim() : null;
  const activeProfileId =
    rawActive && profiles.some((p) => p.id === rawActive)
      ? rawActive
      : (profiles[0]?.id ?? null);

  return { profiles, activeProfileId };
}

function intersectionArea(
  rect: { x: number; y: number; width: number; height: number },
  area: { x: number; y: number; width: number; height: number },
): number {
  const overlapWidth = Math.min(rect.x + rect.width, area.x + area.width) - Math.max(rect.x, area.x);
  const overlapHeight =
    Math.min(rect.y + rect.height, area.y + area.height) - Math.max(rect.y, area.y);
  if (overlapWidth <= 0 || overlapHeight <= 0) return 0;
  return overlapWidth * overlapHeight;
}

export function clampWindowState(
  raw: Partial<WindowState> | Record<string, unknown> | null | undefined,
  displays: readonly DisplayWorkArea[] = [],
): WindowState {
  const input = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const rawWidth =
    typeof input.width === "number" && Number.isFinite(input.width)
      ? Math.round(input.width)
      : DEFAULT_WINDOW_WIDTH;
  const rawHeight =
    typeof input.height === "number" && Number.isFinite(input.height)
      ? Math.round(input.height)
      : DEFAULT_WINDOW_HEIGHT;

  let width = Math.max(MIN_WINDOW_WIDTH, rawWidth);
  let height = Math.max(MIN_WINDOW_HEIGHT, rawHeight);
  const hasX = typeof input.x === "number" && Number.isFinite(input.x);
  const hasY = typeof input.y === "number" && Number.isFinite(input.y);
  let x = hasX ? Math.round(input.x as number) : undefined;
  let y = hasY ? Math.round(input.y as number) : undefined;
  const isMaximized = Boolean(input.isMaximized);

  if (displays.length > 0) {
    let targetArea = displays[0].workArea;
    if (x !== undefined && y !== undefined) {
      let bestArea = 0;
      for (const display of displays) {
        const area = intersectionArea({ x, y, width, height }, display.workArea);
        if (area > bestArea) {
          bestArea = area;
          targetArea = display.workArea;
        }
      }
    }

    const minClampedWidth = Math.min(MIN_WINDOW_WIDTH, targetArea.width);
    const minClampedHeight = Math.min(MIN_WINDOW_HEIGHT, targetArea.height);
    width = Math.max(minClampedWidth, Math.min(width, targetArea.width));
    height = Math.max(minClampedHeight, Math.min(height, targetArea.height));

    if (x !== undefined && y !== undefined) {
      const maxX = targetArea.x + Math.max(0, targetArea.width - width);
      const maxY = targetArea.y + Math.max(0, targetArea.height - height);
      x = Math.min(Math.max(x, targetArea.x), maxX);
      y = Math.min(Math.max(y, targetArea.y), maxY);
    }
  }

  return {
    width,
    height,
    ...(x !== undefined && y !== undefined ? { x, y } : {}),
    ...(isMaximized ? { isMaximized: true } : {}),
  };
}

export interface DesktopStore {
  loadServerProfiles(): Promise<ServerProfilesState>;
  saveServerProfiles(
    profiles: ServerProfile[],
    activeProfileId: string | null,
  ): Promise<ServerProfilesState>;
  getServerProfile(profileId: string): Promise<ServerProfile | null>;
  loadPreferences(): Promise<DesktopPreferences>;
  savePreferences(prefs: Partial<DesktopPreferences>): Promise<DesktopPreferences>;
  loadWindowState(): Promise<WindowState>;
  saveWindowState(state: WindowState): Promise<WindowState>;
  loadUpdateState(): Promise<DesktopUpdateState>;
  saveUpdateState(state: Partial<DesktopUpdateState>): Promise<DesktopUpdateState>;
}

export function createDesktopStore(options: DesktopStoreOptions): DesktopStore {
  const profilesFile = join(options.userDataDir, "server-profiles.json");
  const legacyServerFile = join(options.userDataDir, "server.json");
  const preferencesFile = join(options.userDataDir, "preferences.json");
  const windowStateFile = join(options.userDataDir, "window-state.json");
  const updateStateFile = join(options.userDataDir, "update-state.json");
  const fsOps: ServerStoreFsOps = {
    ...DEFAULT_SERVER_FS_OPS,
    ...options.fsOps,
  };
  const retryDelaysMs = options.retryDelaysMs ?? DEFAULT_FS_RETRY_DELAYS_MS;

  const queues = new Map<string, Promise<unknown>>();
  const enqueue = <T>(key: string, task: () => Promise<T>): Promise<T> => {
    const previous = queues.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    queues.set(
      key,
      next.catch(() => {}),
    );
    return next;
  };

  const loadProfilesUnlocked = async (): Promise<ServerProfilesState> => {
    const result = await readJsonFile(profilesFile, fsOps, retryDelaysMs);
    if (result.status === "ok") {
      return sanitizeProfilesState(result.value);
    }
    if (result.status === "unreadable") {
      throw new ServerStoreUnavailableError(result.error);
    }
    if (result.status === "corrupt") {
      // Do not resurrect legacy server.json when server-profiles.json already exists.
      return { profiles: [], activeProfileId: null };
    }

    // One-time migration when server-profiles.json does not exist (ENOENT).
    const legacy = await readJsonFile(legacyServerFile, fsOps, retryDelaysMs);
    if (legacy.status === "ok" && legacy.value && typeof legacy.value === "object") {
      const legacyObj = legacy.value as Record<string, unknown>;
      const parsed = parseServerEndpoint(legacyObj.origin);
      const allowInsecure = legacyObj.allowInsecure === true;
      if (parsed.ok && (!parsed.insecure || allowInsecure)) {
        const migrated: ServerProfile = {
          id: buildServerProfileId(parsed.endpoint),
          name: deriveServerDisplayName(parsed.endpoint),
          endpoint: parsed.endpoint,
          lastConnectedAt: new Date().toISOString(),
          ...(typeof legacyObj.allowInsecure === "boolean"
            ? { allowInsecure: legacyObj.allowInsecure }
            : {}),
        };
        const migratedState: ServerProfilesState = {
          profiles: [migrated],
          activeProfileId: migrated.id,
        };
        await writeJsonAtomic(profilesFile, migratedState, fsOps, retryDelaysMs);
        return migratedState;
      }
    }

    return { profiles: [], activeProfileId: null };
  };

  const loadUpdateStateUnlocked = async (): Promise<DesktopUpdateState> => {
    const result = await readJsonFile(updateStateFile, fsOps, retryDelaysMs);
    if (result.status !== "ok") return { ...DEFAULT_UPDATE_STATE };
    return normalizeUpdateState(result.value as Partial<DesktopUpdateState>);
  };

  return {
    loadServerProfiles() {
      return enqueue("profiles", loadProfilesUnlocked);
    },

    saveServerProfiles(profiles, activeProfileId) {
      return enqueue("profiles", async () => {
        const sanitized = sanitizeProfilesState({ profiles, activeProfileId });
        await writeJsonAtomic(profilesFile, sanitized, fsOps, retryDelaysMs);
        return sanitized;
      });
    },

    getServerProfile(profileId) {
      return enqueue("profiles", async () => {
        if (!profileId) return null;
        const state = await loadProfilesUnlocked();
        return state.profiles.find((profile) => profile.id === profileId) ?? null;
      });
    },

    loadPreferences() {
      return enqueue("preferences", async () => {
        const result = await readJsonFile(preferencesFile, fsOps, retryDelaysMs);
        if (result.status !== "ok") {
          return { ...DEFAULT_DESKTOP_PREFERENCES };
        }
        return normalizeDesktopPreferences(result.value as Partial<DesktopPreferences>);
      });
    },

    savePreferences(prefs) {
      return enqueue("preferences", async () => {
        const normalized = normalizeDesktopPreferences(prefs);
        await writeJsonAtomic(preferencesFile, normalized, fsOps, retryDelaysMs);
        return normalized;
      });
    },

    loadWindowState() {
      return enqueue("window", async () => {
        const displays = options.getDisplays?.() ?? [];
        const result = await readJsonFile(windowStateFile, fsOps, retryDelaysMs);
        if (result.status !== "ok") {
          return clampWindowState(null, displays);
        }
        return clampWindowState(result.value as Partial<WindowState>, displays);
      });
    },

    saveWindowState(state) {
      return enqueue("window", async () => {
        const displays = options.getDisplays?.() ?? [];
        const clamped = clampWindowState(state, displays);
        await writeJsonAtomic(windowStateFile, clamped, fsOps, retryDelaysMs);
        return clamped;
      });
    },

    loadUpdateState() {
      return enqueue("update-state", loadUpdateStateUnlocked);
    },

    saveUpdateState(state) {
      return enqueue("update-state", async () => {
        const current = await loadUpdateStateUnlocked();
        const normalized = normalizeUpdateState({
          lastCheckedAt:
            state.lastCheckedAt !== undefined ? state.lastCheckedAt : current.lastCheckedAt,
          skippedVersion:
            state.skippedVersion !== undefined ? state.skippedVersion : current.skippedVersion,
        });
        await writeJsonAtomic(updateStateFile, normalized, fsOps, retryDelaysMs);
        return normalized;
      });
    },
  };
}
