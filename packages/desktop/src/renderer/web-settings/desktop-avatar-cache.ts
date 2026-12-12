/**
 * Web 前端 `@/lib/avatar-image-cache` 在桌面端的替代实现。
 *
 * 渲染进程受 CSP 限制（`img-src 'self' data: blob: aichat-media:`），
 * 站内相对路径与需要 Bearer 的图片必须走 `aichat-media://` 特权协议，
 * 因此统一交给 `DesktopApiClient.resolveMediaUrl` 解析。
 */
import { getDesktopWebSettingsRuntime } from "./runtime-context";

const avatarPreloadTasks = new Map<string, Promise<void>>();

export const normalizeAvatarUrl = (value?: string | null): string => {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized) return "";
  if (/^(?:data:|blob:|aichat-media:)/i.test(normalized)) return normalized;

  const apiClient = getDesktopWebSettingsRuntime().apiClient;
  if (apiClient) {
    return apiClient.resolveMediaUrl(normalized) || normalized;
  }

  if (/^https?:\/\//i.test(normalized) || normalized.startsWith("/")) {
    return normalized;
  }
  return "";
};

export const preloadAvatarImage = async (url?: string | null): Promise<void> => {
  const normalized = normalizeAvatarUrl(url);
  if (!normalized) return;
  if (typeof window === "undefined") return;

  const inFlight = avatarPreloadTasks.get(normalized);
  if (inFlight) return inFlight;

  const task = new Promise<void>((resolve) => {
    const image = new window.Image();
    image.decoding = "async";
    image.onload = () => resolve();
    image.onerror = () => resolve();
    image.src = normalized;
  }).finally(() => {
    avatarPreloadTasks.delete(normalized);
  });

  avatarPreloadTasks.set(normalized, task);
  return task;
};
