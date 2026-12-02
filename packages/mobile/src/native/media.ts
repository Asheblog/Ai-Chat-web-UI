import * as DocumentPicker from "expo-document-picker";
import { Directory, File, Paths } from "expo-file-system";
import * as ImagePicker from "expo-image-picker";
import * as MediaLibrary from "expo-media-library";
import * as Sharing from "expo-sharing";

import { shouldAttachImageAuthHeader } from "../utils/image-auth";
import {
  imageLimitMessage,
  remainingImageSlots,
  toPendingImageAttachments,
  type ExistingImageState,
  type ImagePickResult,
} from "./image-attachment";
import {
  imageExtensionForMime,
  parseImageDataUri,
  resolveImageMimeFromUri,
} from "./image-format";

type DocPickResult =
  | { ok: true; file: { uri: string; name: string; mimeType?: string } | null }
  | { ok: false; message: string };

type ActionResult = { ok: true } | { ok: false; message: string };

export type ImageAuthOptions = {
  authToken?: string | null;
  endpoint?: string | null;
};

type MaterializedImage = {
  file: File;
  mimeType: string;
  isTempCacheFile: boolean;
};

export const CACHE_TEMP_FILE_TTL_MS = 60 * 60 * 1000;
const MAX_TRACKED_SHARE_URIS = 50;
const activeShareUris = new Set<string>();

function untrackActiveShareUri(uri: string): void {
  activeShareUris.delete(uri);
}

function trackActiveShareUri(uri: string): void {
  if (!uri) return;
  if (activeShareUris.has(uri)) {
    activeShareUris.delete(uri);
  }
  while (activeShareUris.size >= MAX_TRACKED_SHARE_URIS) {
    const oldest = activeShareUris.values().next().value;
    if (oldest === undefined) break;
    activeShareUris.delete(oldest);
  }
  activeShareUris.add(uri);
}

export function resolveMediaAuthHeaders(
  uri: string,
  auth?: ImageAuthOptions,
): Record<string, string> | undefined {
  if (!auth?.authToken || !auth?.endpoint) return undefined;
  return shouldAttachImageAuthHeader(uri, auth.endpoint)
    ? { Authorization: `Bearer ${auth.authToken}` }
    : undefined;
}

function normalizeDirUriPrefix(uri: string): string {
  return uri.endsWith("/") ? uri : `${uri}/`;
}

function isDirectoryEntry(entry: Directory | File): entry is Directory {
  return (
    entry instanceof Directory ||
    ("list" in entry && typeof (entry as { list?: unknown }).list === "function")
  );
}

function parseTimestampFromImageName(name: string): number | null {
  const match = /^aichat-img-(\d+)-/i.exec(name);
  if (!match) return null;
  const ts = Number(match[1]);
  return Number.isFinite(ts) && ts > 0 ? ts : null;
}

function resolveCacheEntryTimestamp(file: File): number | null {
  const direct =
    typeof file.lastModified === "number" && Number.isFinite(file.lastModified)
      ? file.lastModified
      : typeof file.modificationTime === "number" && Number.isFinite(file.modificationTime)
        ? file.modificationTime
        : null;
  if (direct !== null && direct > 0) {
    return direct;
  }
  try {
    const info = typeof file.info === "function" ? file.info() : null;
    if (info && typeof info.modificationTime === "number" && Number.isFinite(info.modificationTime)) {
      return info.modificationTime;
    }
  } catch {
    // Ignore unreadable file metadata
  }
  return parseTimestampFromImageName(file.name);
}

function safeDeleteCacheFile(file: File): boolean {
  try {
    if (file.exists) {
      file.delete();
      return true;
    }
  } catch {
    // Best-effort cleanup; ignore native fs races
  }
  return false;
}

function sweepExpiredFilesInDir(
  dir: Directory,
  options: {
    now: number;
    maxAgeMs: number;
    excludeUris: ReadonlySet<string>;
    depth: number;
    maxDepth: number;
  },
): number {
  let removed = 0;
  let entries: (Directory | File)[];
  try {
    if (!dir.exists) return 0;
    entries = dir.list();
  } catch {
    return 0;
  }

  for (const entry of entries) {
    if (isDirectoryEntry(entry)) {
      if (options.depth < options.maxDepth) {
        removed += sweepExpiredFilesInDir(entry, {
          ...options,
          depth: options.depth + 1,
        });
      }
      continue;
    }

    if (options.excludeUris.has(entry.uri) || activeShareUris.has(entry.uri)) {
      continue;
    }
    const ts = resolveCacheEntryTimestamp(entry);
    if (ts !== null && options.now - ts >= options.maxAgeMs) {
      if (safeDeleteCacheFile(entry)) {
        removed += 1;
      }
    }
  }
  return removed;
}

/**
 * 清理 Paths.cache 下过期的 `aichat-img-*` 临时图片与 `DocumentPicker` 文档副本。
 * 正在分享或刚分享的 URI（`activeShareUris` / `excludeUris`）始终跳过，避免影响外部接收应用读取。
 */
export function cleanupStaleMediaCacheFiles(options?: {
  cacheDir?: Directory;
  now?: number;
  maxAgeMs?: number;
  excludeUris?: ReadonlySet<string>;
}): number {
  let removed = 0;
  try {
    const cacheDir = options?.cacheDir ?? Paths.cache;
    if (!cacheDir?.exists) return 0;
    const now = options?.now ?? Date.now();
    const maxAgeMs = options?.maxAgeMs ?? CACHE_TEMP_FILE_TTL_MS;
    const excludeUris = options?.excludeUris ?? new Set<string>();

    const entries = cacheDir.list();
    for (const entry of entries) {
      if (isDirectoryEntry(entry)) {
        if (entry.name === "DocumentPicker") {
          removed += sweepExpiredFilesInDir(entry, {
            now,
            maxAgeMs,
            excludeUris,
            depth: 0,
            maxDepth: 2,
          });
        }
        continue;
      }

      if (!entry.name.startsWith("aichat-img-")) continue;
      if (excludeUris.has(entry.uri) || activeShareUris.has(entry.uri)) continue;
      const ts = resolveCacheEntryTimestamp(entry);
      if (ts !== null && now - ts >= maxAgeMs) {
        if (safeDeleteCacheFile(entry)) {
          removed += 1;
        }
      }
    }
  } catch {
    // Best-effort cleanup
  }
  return removed;
}

/**
 * 上传流程结束后立即清理 DocumentPicker 复制到缓存目录的临时文件。
 * 仅清理位于 `Paths.cache` 目录下的 `file://` 副本，绝不误删外部路径或 `content://`。
 */
export function cleanupPickedCacheFile(
  uri: string | null | undefined,
  cacheDir: Directory = Paths.cache,
): boolean {
  if (typeof uri !== "string" || !uri.startsWith("file://")) {
    return false;
  }
  if (activeShareUris.has(uri)) {
    return false;
  }
  try {
    const cachePrefix = normalizeDirUriPrefix(cacheDir.uri);
    if (!uri.startsWith(cachePrefix)) {
      return false;
    }
    return safeDeleteCacheFile(new File(uri));
  } catch {
    return false;
  }
}

export async function takePhotoWithCamera(
  existing: ExistingImageState = [],
): Promise<ImagePickResult> {
  if (remainingImageSlots(existing) <= 0) {
    return { ok: false, message: imageLimitMessage() };
  }

  try {
    const perm = await ImagePicker.requestCameraPermissionsAsync();
    if (!perm.granted) {
      return { ok: false, message: "需要授予相机权限才能拍照发送。" };
    }
    const result = await ImagePicker.launchCameraAsync({
      mediaTypes: ["images"],
      quality: 0.85,
      base64: true,
    });
    if (result.canceled || !result.assets?.length) {
      return { ok: true, images: [] };
    }
    return toPendingImageAttachments(result.assets, existing);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "无法打开相机。",
    };
  }
}

export async function pickImagesFromLibrary(
  existing: ExistingImageState = [],
): Promise<ImagePickResult> {
  const remaining = remainingImageSlots(existing);
  if (remaining <= 0) {
    return { ok: false, message: imageLimitMessage() };
  }

  try {
    const perm = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (!perm.granted) {
      return { ok: false, message: "需要授予相册访问权限才能选择图片。" };
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ["images"],
      allowsMultipleSelection: true,
      selectionLimit: remaining,
      quality: 0.85,
      base64: true,
    });
    if (result.canceled || !result.assets?.length) {
      return { ok: true, images: [] };
    }
    return toPendingImageAttachments(result.assets, existing);
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "无法打开系统相册。",
    };
  }
}

export async function pickDocumentFile(): Promise<DocPickResult> {
  try {
    const result = await DocumentPicker.getDocumentAsync({
      multiple: false,
      copyToCacheDirectory: true,
    });
    if (result.canceled || !result.assets?.length) {
      return { ok: true, file: null };
    }
    const asset = result.assets[0];
    return {
      ok: true,
      file: {
        uri: asset.uri,
        name: asset.name,
        mimeType: asset.mimeType ?? undefined,
      },
    };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "选择文档失败。",
    };
  }
}

function createCacheImageFile(extension: string): File {
  const suffix = Math.random().toString(36).slice(2, 8);
  return new File(Paths.cache, `aichat-img-${Date.now()}-${suffix}${extension}`);
}

/**
 * 把 data URI / file URI / http(s) URL 落成带正确后缀的本地文件，供保存相册与系统分享使用。
 * 旧实现固定写 .png，而生成图片或 AI 图片经常是 JPEG/WebP，后缀与 MIME 会不一致。
 */
async function materializeImageToCache(
  imageUri: string,
  auth?: ImageAuthOptions,
): Promise<MaterializedImage> {
  const parsed = parseImageDataUri(imageUri);
  if (parsed) {
    cleanupStaleMediaCacheFiles();
    const mimeType = resolveImageMimeFromUri(imageUri);
    const target = createCacheImageFile(imageExtensionForMime(mimeType));
    target.create({ overwrite: true, intermediates: true });

    if (parsed.isBase64) {
      const data = parsed.data.replace(/\s+/g, "");
      if (!data) {
        throw new Error("图片数据为空。");
      }
      target.write(data, { encoding: "base64" });
    } else {
      try {
        target.write(decodeURIComponent(parsed.data), { encoding: "utf8" });
      } catch {
        throw new Error("图片数据格式不受支持。");
      }
    }

    return { file: target, mimeType, isTempCacheFile: true };
  }

  if (imageUri.startsWith("file://")) {
    return {
      file: new File(imageUri),
      mimeType: resolveImageMimeFromUri(imageUri),
      isTempCacheFile: false,
    };
  }

  cleanupStaleMediaCacheFiles();
  const mimeType = resolveImageMimeFromUri(imageUri);
  const target = createCacheImageFile(imageExtensionForMime(mimeType));
  const headers = resolveMediaAuthHeaders(imageUri, auth);
  const file = await File.downloadFileAsync(imageUri, target, {
    idempotent: true,
    ...(headers ? { headers } : {}),
  });
  return { file, mimeType, isTempCacheFile: true };
}

export async function saveImageToLibrary(
  imageUri: string,
  auth?: ImageAuthOptions,
): Promise<ActionResult> {
  let materialized: MaterializedImage | null = null;
  try {
    const perm = await MediaLibrary.requestPermissionsAsync(true);
    if (!perm.granted) {
      return { ok: false, message: "未获得保存图片到相册的权限。" };
    }
    materialized = await materializeImageToCache(imageUri, auth);
    await MediaLibrary.Asset.create(materialized.file.uri);
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "保存图片失败。",
    };
  } finally {
    if (materialized?.isTempCacheFile && !activeShareUris.has(materialized.file.uri)) {
      safeDeleteCacheFile(materialized.file);
    }
  }
}

export async function shareImageFile(
  imageUri: string,
  auth?: ImageAuthOptions,
): Promise<ActionResult> {
  try {
    const available = await Sharing.isAvailableAsync();
    if (!available) {
      return { ok: false, message: "当前设备不支持系统文件分享。" };
    }
    const { file, mimeType } = await materializeImageToCache(imageUri, auth);
    trackActiveShareUri(file.uri);
    try {
      await Sharing.shareAsync(file.uri, { mimeType });
    } catch (error) {
      // 分享没有发出：没有任何外部应用持有这份临时文件，立即解除保护交给过期清理回收。
      untrackActiveShareUri(file.uri);
      throw error;
    }
    return { ok: true };
  } catch (error) {
    return {
      ok: false,
      message: error instanceof Error ? error.message : "分享图片失败。",
    };
  }
}
