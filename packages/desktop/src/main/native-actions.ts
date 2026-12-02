import {
  clipboard,
  ClipboardItem,
  dialog,
  nativeImage,
  Notification,
  shell,
  type BrowserWindow,
} from "electron";
import { open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { PickedFile, SaveFileResult } from "../shared/ipc-contract";
import type { ApiProxy } from "./api-proxy";
import { externalWebUrl } from "./connection";

const MAX_PICKED_IMAGE_READ_BYTES = 25 * 1024 * 1024;
const MAX_PICKED_IMAGE_COUNT = 16;
const MAX_PICKED_DOCUMENT_BYTES = 100 * 1024 * 1024;
const MAX_APPROVED_PATHS = 500;
const MAX_DATA_URL_BYTES = 50 * 1024 * 1024;
export const MAX_REMOTE_SAVE_BYTES = 256 * 1024 * 1024;
const REMOTE_IMAGE_TIMEOUT_MS = 30_000;

type RemoteAsset = { profileId: string; endpoint: string; url: string };

const MIME_BY_EXT: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".bmp": "image/bmp",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".tsv": "text/tab-separated-values",
  ".json": "application/json",
  ".xml": "application/xml",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".doc": "application/msword",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xls": "application/vnd.ms-excel",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".ppt": "application/vnd.ms-powerpoint",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".py": "text/x-python",
  ".js": "text/javascript",
  ".ts": "text/typescript",
  ".html": "text/html",
  ".css": "text/css",
  ".zip": "application/zip",
};

function detectImageMime(buffer: Buffer, filePath: string): string {
  if (buffer.length >= 8 && buffer[0] === 0x89 && buffer.toString("ascii", 1, 4) === "PNG") {
    return "image/png";
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return "image/jpeg";
  }
  const gif = buffer.length >= 6 ? buffer.toString("ascii", 0, 6) : "";
  if (gif === "GIF87a" || gif === "GIF89a") {
    return "image/gif";
  }
  if (
    buffer.length >= 12 &&
    buffer.toString("ascii", 0, 4) === "RIFF" &&
    buffer.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }
  if (buffer.length >= 2 && buffer.toString("ascii", 0, 2) === "BM") {
    return "image/bmp";
  }
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "image/png";
}

function detectDocumentMime(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_BY_EXT[ext] ?? "application/octet-stream";
}

async function copyNativeImage(image: Electron.NativeImage): Promise<boolean> {
  if (image.isEmpty()) return false;
  await clipboard.write([
    new ClipboardItem({
      "image/png": new Blob([new Uint8Array(image.toPNG())], { type: "image/png" }),
    }),
  ]);
  return true;
}

async function readImageBytes(response: Response): Promise<Buffer | null> {
  if (!response.body) return null;
  if (Number(response.headers.get("Content-Length")) > MAX_PICKED_IMAGE_READ_BYTES) {
    await response.body.cancel().catch(() => {});
    return null;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(chunks, size);
      size += value.byteLength;
      if (size > MAX_PICKED_IMAGE_READ_BYTES) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
}

function sanitizeSuggestedName(name: string, fallback = "download"): string {
  const base = path.basename((name || "").trim()).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
  return base || fallback;
}

async function writeBufferAtomic(targetPath: string, data: Uint8Array): Promise<void> {
  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    await writeFile(tempPath, data);
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

class RemoteFileSizeLimitError extends Error {
  constructor(maxBytes: number) {
    const maxMb = Math.max(1, Math.round(maxBytes / (1024 * 1024)));
    super(`文件体积超过桌面端保存上限（${maxMb} MB）。`);
    this.name = "RemoteFileSizeLimitError";
  }
}

async function streamResponseToFileAtomic(
  response: Response,
  targetPath: string,
  maxBytes: number,
): Promise<void> {
  const contentLengthHeader = response.headers.get("Content-Length");
  const declaredLength = contentLengthHeader ? Number(contentLengthHeader) : Number.NaN;
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new RemoteFileSizeLimitError(maxBytes);
  }

  if (!response.body) {
    const arrayBuffer = await response.arrayBuffer();
    if (arrayBuffer.byteLength > maxBytes) {
      throw new RemoteFileSizeLimitError(maxBytes);
    }
    await writeBufferAtomic(targetPath, new Uint8Array(arrayBuffer));
    return;
  }

  const tempPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  const reader = response.body.getReader();
  const handle = await open(tempPath, "w");
  let totalBytes = 0;

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new RemoteFileSizeLimitError(maxBytes);
      }

      let offset = 0;
      while (offset < value.byteLength) {
        const { bytesWritten } = await handle.write(value, offset, value.byteLength - offset);
        if (bytesWritten <= 0) {
          throw new Error("写入本地文件失败。");
        }
        offset += bytesWritten;
      }
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    await handle.close().catch(() => {});
    await unlink(tempPath).catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }

  try {
    await handle.close();
    await rename(tempPath, targetPath);
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

function decodeDataUrlToBuffer(dataUrl: string): Buffer | null {
  if (typeof dataUrl !== "string" || !dataUrl.startsWith("data:")) return null;
  const commaIndex = dataUrl.indexOf(",");
  if (commaIndex <= 4) return null;
  const header = dataUrl.slice(5, commaIndex);
  const payload = dataUrl.slice(commaIndex + 1);
  const isBase64 = header
    .split(";")
    .some((part) => part.trim().toLowerCase() === "base64");

  if (isBase64) {
    const clean = payload.replace(/\s+/g, "");
    const buf = Buffer.from(clean, "base64");
    return buf.byteLength <= MAX_DATA_URL_BYTES ? buf : null;
  }

  try {
    const decoded = decodeURIComponent(payload);
    const buf = Buffer.from(decoded, "utf8");
    return buf.byteLength <= MAX_DATA_URL_BYTES ? buf : null;
  } catch {
    return null;
  }
}

export type NativeActionsDeps = {
  getWindow: () => BrowserWindow | null;
  apiProxy: Pick<ApiProxy, "fetchMedia">;
  maxRemoteSaveBytes?: number;
};

export interface NativeActions {
  openExternal(url: string): Promise<boolean>;
  copyText(text: string): Promise<void>;
  copyImageDataUrl(dataUrl: string): Promise<boolean>;
  copyRemoteImage(req: RemoteAsset): Promise<boolean>;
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
  isApprovedFilePath(filePath: string): boolean;
}

export function createNativeActions(deps: NativeActionsDeps): NativeActions {
  const approvedFilePaths = new Set<string>();
  const maxRemoteSaveBytes =
    typeof deps.maxRemoteSaveBytes === "number" &&
    Number.isFinite(deps.maxRemoteSaveBytes) &&
    deps.maxRemoteSaveBytes > 0
      ? Math.floor(deps.maxRemoteSaveBytes)
      : MAX_REMOTE_SAVE_BYTES;

  const approvePath = (filePath: string): string => {
    const resolved = path.resolve(filePath);
    if (approvedFilePaths.size >= MAX_APPROVED_PATHS) {
      const oldest = approvedFilePaths.values().next().value;
      if (oldest) approvedFilePaths.delete(oldest);
    }
    approvedFilePaths.add(resolved);
    return resolved;
  };

  return {
    isApprovedFilePath(filePath: string): boolean {
      if (typeof filePath !== "string" || !filePath.trim()) return false;
      return approvedFilePaths.has(path.resolve(filePath));
    },

    async openExternal(url: string): Promise<boolean> {
      const validUrl = externalWebUrl(url);
      if (!validUrl) return false;
      try {
        await shell.openExternal(validUrl.toString());
        return true;
      } catch {
        return false;
      }
    },

    async copyText(text: string): Promise<void> {
      if (typeof text !== "string") return;
      await clipboard.writeText(text);
    },

    async copyImageDataUrl(dataUrl: string): Promise<boolean> {
      if (typeof dataUrl !== "string" || !/^data:image\//i.test(dataUrl)) {
        return false;
      }
      try {
        return await copyNativeImage(nativeImage.createFromDataURL(dataUrl));
      } catch {
        return false;
      }
    },

    async copyRemoteImage(req): Promise<boolean> {
      try {
        const result = await deps.apiProxy.fetchMedia({
          profileId: req.profileId,
          endpoint: req.endpoint,
          rawUrl: req.url,
          signal: AbortSignal.timeout(REMOTE_IMAGE_TIMEOUT_MS),
        });
        if (!result.ok) return false;
        const { response } = result;
        if (!response.ok || !/^image\//i.test(response.headers.get("Content-Type") ?? "")) {
          await response.body?.cancel().catch(() => {});
          return false;
        }
        const buffer = await readImageBytes(response);
        return buffer ? await copyNativeImage(nativeImage.createFromBuffer(buffer)) : false;
      } catch {
        return false;
      }
    },

    async pickImages(): Promise<PickedFile[]> {
      const win = deps.getWindow();
      const dialogOptions: Electron.OpenDialogOptions = {
        title: "选择图片",
        properties: ["openFile", "multiSelections"],
        filters: [
          {
            name: "图片文件",
            extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"],
          },
        ],
      };
      const result = win
        ? await dialog.showOpenDialog(win, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);

      if (result.canceled || result.filePaths.length === 0) {
        return [];
      }

      const selectedPaths = result.filePaths.slice(0, MAX_PICKED_IMAGE_COUNT);
      const picked: PickedFile[] = [];

      for (const rawPath of selectedPaths) {
        try {
          const resolved = path.resolve(rawPath);
          const fileStat = await stat(resolved);
          if (!fileStat.isFile()) continue;

          if (fileStat.size > MAX_PICKED_IMAGE_READ_BYTES) {
            picked.push({
              name: path.basename(resolved),
              mimeType: detectDocumentMime(resolved),
              sizeBytes: fileStat.size,
              filePath: approvePath(resolved),
              width: null,
              height: null,
            });
            continue;
          }

          const buffer = await readFile(resolved);
          const mimeType = detectImageMime(buffer, resolved);
          const img = nativeImage.createFromBuffer(buffer);
          const size = img.isEmpty() ? { width: 0, height: 0 } : img.getSize();

          picked.push({
            name: path.basename(resolved),
            mimeType,
            sizeBytes: fileStat.size,
            filePath: approvePath(resolved),
            base64: buffer.toString("base64"),
            width: size.width > 0 ? size.width : null,
            height: size.height > 0 ? size.height : null,
          });
        } catch {
          // Skip unreadable files cleanly
        }
      }

      return picked;
    },

    async pickDocuments(): Promise<PickedFile[]> {
      const win = deps.getWindow();
      const dialogOptions: Electron.OpenDialogOptions = {
        title: "选择文件",
        properties: ["openFile", "multiSelections"],
        filters: [
          {
            name: "常用文档与数据文件",
            extensions: [
              "pdf",
              "docx",
              "doc",
              "txt",
              "md",
              "csv",
              "tsv",
              "json",
              "xml",
              "yaml",
              "yml",
              "xlsx",
              "xls",
              "pptx",
              "py",
              "js",
              "ts",
              "html",
              "css",
              "zip",
            ],
          },
          { name: "所有文件", extensions: ["*"] },
        ],
      };

      const result = win
        ? await dialog.showOpenDialog(win, dialogOptions)
        : await dialog.showOpenDialog(dialogOptions);

      if (result.canceled || result.filePaths.length === 0) {
        return [];
      }

      const picked: PickedFile[] = [];
      for (const rawPath of result.filePaths) {
        try {
          const resolved = path.resolve(rawPath);
          const fileStat = await stat(resolved);
          if (!fileStat.isFile() || fileStat.size > MAX_PICKED_DOCUMENT_BYTES) {
            continue;
          }
          picked.push({
            name: path.basename(resolved),
            mimeType: detectDocumentMime(resolved),
            sizeBytes: fileStat.size,
            filePath: approvePath(resolved),
          });
        } catch {
          // Skip unreadable files cleanly
        }
      }

      return picked;
    },

    async saveRemoteFile(req): Promise<SaveFileResult> {
      const mediaResult = await deps.apiProxy.fetchMedia({
        profileId: req.profileId,
        endpoint: req.endpoint,
        rawUrl: req.url,
      });

      if (!mediaResult.ok) {
        return { ok: false, message: mediaResult.message };
      }

      const { response } = mediaResult;
      if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, message: `下载失败，服务端返回 ${response.status}。` };
      }

      const contentLengthHeader = response.headers.get("Content-Length");
      const declaredLength = contentLengthHeader ? Number(contentLengthHeader) : Number.NaN;
      if (Number.isFinite(declaredLength) && declaredLength > maxRemoteSaveBytes) {
        await response.body?.cancel().catch(() => {});
        return {
          ok: false,
          message: new RemoteFileSizeLimitError(maxRemoteSaveBytes).message,
        };
      }

      const win = deps.getWindow();
      const saveOptions: Electron.SaveDialogOptions = {
        title: "保存文件",
        defaultPath: sanitizeSuggestedName(req.suggestedName, "download"),
      };
      const dialogResult = win
        ? await dialog.showSaveDialog(win, saveOptions)
        : await dialog.showSaveDialog(saveOptions);

      if (dialogResult.canceled || !dialogResult.filePath) {
        await response.body?.cancel().catch(() => {});
        return { ok: false, cancelled: true };
      }

      try {
        await streamResponseToFileAtomic(response, dialogResult.filePath, maxRemoteSaveBytes);
        return { ok: true, filePath: dialogResult.filePath };
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? error.message : "保存文件失败。",
        };
      }
    },

    async saveDataUrl(req): Promise<SaveFileResult> {
      const buffer = decodeDataUrlToBuffer(req.dataUrl);
      if (!buffer) {
        return { ok: false, message: "无效的图片数据或数据过大。" };
      }

      const win = deps.getWindow();
      const saveOptions: Electron.SaveDialogOptions = {
        title: "保存图片",
        defaultPath: sanitizeSuggestedName(req.suggestedName, "image.png"),
      };
      const dialogResult = win
        ? await dialog.showSaveDialog(win, saveOptions)
        : await dialog.showSaveDialog(saveOptions);

      if (dialogResult.canceled || !dialogResult.filePath) {
        return { ok: false, cancelled: true };
      }

      try {
        await writeBufferAtomic(dialogResult.filePath, buffer);
        return { ok: true, filePath: dialogResult.filePath };
      } catch (error) {
        return {
          ok: false,
          message: error instanceof Error ? error.message : "保存图片失败。",
        };
      }
    },

    async notify(req): Promise<void> {
      if (!Notification.isSupported()) return;
      const title = typeof req?.title === "string" && req.title.trim() ? req.title.trim() : "AI Chat";
      const body = typeof req?.body === "string" ? req.body : "";
      const notification = new Notification({ title, body });
      notification.on("click", () => {
        const win = deps.getWindow();
        if (!win || win.isDestroyed()) return;
        if (win.isMinimized()) win.restore();
        win.show();
        win.focus();
      });
      notification.show();
    },
  };
}
