import { isSafeExternalUrl } from "../../domain/cot-timeline-model";
import type { DesktopBridge, SaveFileResult } from "../../../shared/ipc-contract";

export async function copyTextToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    const nativeCopy = window.aichatDesktop?.native?.copyText;
    if (nativeCopy) {
      await nativeCopy(text);
      return true;
    }
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    return false;
  }
  return false;
}

export async function openExternalUrl(url: string | null | undefined): Promise<boolean> {
  if (!isSafeExternalUrl(url)) return false;
  const trimmed = url!.trim();
  try {
    const nativeOpen = window.aichatDesktop?.native?.openExternal;
    if (nativeOpen) {
      return await nativeOpen(trimmed);
    }
  } catch {
    return false;
  }
  return false;
}

export async function copyImageDataUrlToClipboard(dataUrl: string): Promise<boolean> {
  try {
    const nativeCopyImg = window.aichatDesktop?.native?.copyImageDataUrl;
    if (nativeCopyImg) {
      return await nativeCopyImg(dataUrl);
    }
  } catch {
    return false;
  }
  return false;
}

export async function copyRemoteImageToClipboard(
  req: Parameters<DesktopBridge["native"]["copyRemoteImage"]>[0],
): Promise<boolean> {
  try {
    return (await window.aichatDesktop?.native?.copyRemoteImage?.(req)) ?? false;
  } catch {
    return false;
  }
}

export async function saveRemoteAsset(req: {
  profileId: string;
  endpoint: string;
  url: string;
  suggestedName: string;
}): Promise<SaveFileResult> {
  const nativeSave = window.aichatDesktop?.native?.saveRemoteFile;
  if (!nativeSave) {
    return { ok: false, message: "当前环境不支持保存文件。" };
  }
  return nativeSave(req);
}

export async function saveDataUrlAsset(req: {
  dataUrl: string;
  suggestedName: string;
}): Promise<SaveFileResult> {
  const nativeSave = window.aichatDesktop?.native?.saveDataUrl;
  if (!nativeSave) {
    return { ok: false, message: "当前环境不支持保存文件。" };
  }
  return nativeSave(req);
}
