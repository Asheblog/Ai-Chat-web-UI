import type { DesktopApiClient } from "../api/desktop-api-client";
import type { ThemeMode } from "../../shared/types";

export type DesktopSettingsAuditTab = "skill-audit" | "task-trace" | "system-logs";

export type NavigateSettingsLeafOptions = {
  auditTab?: DesktopSettingsAuditTab;
  cardKey?: string;
};

export type DesktopWebSettingsRuntime = {
  apiClient: DesktopApiClient | null;
  profileId: string | null;
  endpoint: string | null;
  allowInsecure?: boolean;
  themeMode: ThemeMode;
  onChangeThemeMode: ((mode: ThemeMode) => void) | null;
  onNavigateSettingsLeaf: ((leafKey: string, options?: NavigateSettingsLeafOptions) => void) | null;
};

type RuntimeListener = (runtime: DesktopWebSettingsRuntime) => void;
type ThemeListener = (mode: ThemeMode) => void;

const EMPTY_RUNTIME: DesktopWebSettingsRuntime = {
  apiClient: null,
  profileId: null,
  endpoint: null,
  themeMode: "system",
  onChangeThemeMode: null,
  onNavigateSettingsLeaf: null,
};

let currentRuntime: DesktopWebSettingsRuntime = EMPTY_RUNTIME;
const runtimeListeners = new Set<RuntimeListener>();
const themeListeners = new Set<ThemeListener>();

function emit(): void {
  for (const listener of [...runtimeListeners]) {
    listener(currentRuntime);
  }
}

/** 把主题变化通知给 `next-themes` 适配层（桌面端主题的唯一事实源是偏好）。 */
export function notifyDesktopThemeMode(): void {
  const mode = currentRuntime.themeMode;
  for (const listener of [...themeListeners]) {
    listener(mode);
  }
}

/** 提交期广播运行时快照，供 useSyncExternalStore 订阅者刷新。 */
export function emitDesktopWebSettingsRuntime(): void {
  emit();
}

/**
 * 写入运行时上下文（服务器 / 账号 / 主题 / 跳转回调）。
 *
 * 渲染期写调用必须传 `{ silent: true }`：宿主在 render 中同步写入是为了让
 * 子组件的首次 effect 就能读到正确的服务器与账号，但此时同步通知订阅者会触发
 * React「渲染期更新其他组件」告警，因此改为提交后由宿主调用
 * `emitDesktopWebSettingsRuntime()` / `notifyDesktopThemeMode()`。
 */
export function setDesktopWebSettingsRuntime(
  patch: Partial<DesktopWebSettingsRuntime>,
  options?: { silent?: boolean },
): DesktopWebSettingsRuntime {
  const nextThemeMode = patch.themeMode ?? currentRuntime.themeMode;
  const themeChanged = nextThemeMode !== currentRuntime.themeMode;
  currentRuntime = { ...currentRuntime, ...patch, themeMode: nextThemeMode };
  if (options?.silent) return currentRuntime;
  emit();
  if (themeChanged) notifyDesktopThemeMode();
  return currentRuntime;
}

export function clearDesktopWebSettingsRuntime(): void {
  currentRuntime = EMPTY_RUNTIME;
  emit();
}

export function getDesktopWebSettingsRuntime(): DesktopWebSettingsRuntime {
  return currentRuntime;
}

export function subscribeDesktopWebSettingsRuntime(listener: RuntimeListener): () => void {
  runtimeListeners.add(listener);
  return () => {
    runtimeListeners.delete(listener);
  };
}

export function subscribeDesktopThemeMode(listener: ThemeListener): () => void {
  themeListeners.add(listener);
  return () => {
    themeListeners.delete(listener);
  };
}

export function changeDesktopThemeMode(mode: ThemeMode): void {
  const handler = currentRuntime.onChangeThemeMode;
  if (handler) {
    handler(mode);
    return;
  }
  setDesktopWebSettingsRuntime({ themeMode: mode });
}

/**
 * 账号 / 服务器切换时必须彻底丢弃 Web 设置界面的状态。
 * 宿主组件挂载后注册清理函数；未加载过设置界面时这里是空操作，
 * 因此启动与登录流程不会因为额外 import 而引入前端 store。
 */
let resetter: (() => void) | null = null;

export function registerDesktopWebSettingsResetter(fn: (() => void) | null): void {
  resetter = fn;
}

export function resetDesktopWebSettingsIfLoaded(): void {
  const fn = resetter;
  resetter = null;
  clearDesktopWebSettingsRuntime();
  if (fn) {
    try {
      fn();
    } catch {
      // 清理失败不应阻断登出 / 切站流程
    }
  }
}
