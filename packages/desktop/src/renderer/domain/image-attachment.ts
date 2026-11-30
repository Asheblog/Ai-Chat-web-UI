import { DEFAULT_CHAT_IMAGE_LIMITS, type ChatImageLimitConfig } from "@aichat/shared/image-limits";
import type { PickedFile } from "../../shared/ipc-contract";
import type { PendingImageAttachment } from "../../shared/types";

const MIME_BY_EXTENSION: Record<string, string> = {
  avif: "image/avif",
  bmp: "image/bmp",
  gif: "image/gif",
  heic: "image/heic",
  heif: "image/heif",
  jpeg: "image/jpeg",
  jpg: "image/jpeg",
  png: "image/png",
  svg: "image/svg+xml",
  tif: "image/tiff",
  tiff: "image/tiff",
  webp: "image/webp",
};

const EXTENSION_BY_MIME: Record<string, string> = {
  "image/avif": ".avif",
  "image/bmp": ".bmp",
  "image/gif": ".gif",
  "image/heic": ".heic",
  "image/heif": ".heic",
  "image/jpeg": ".jpg",
  "image/png": ".png",
  "image/svg+xml": ".svg",
  "image/tiff": ".tiff",
  "image/webp": ".webp",
};

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const BASE64_VALUE_BY_CODE = (() => {
  const values = new Int16Array(128).fill(-1);
  for (let index = 0; index < BASE64_ALPHABET.length; index += 1) {
    values[BASE64_ALPHABET.charCodeAt(index)] = index;
  }
  return values;
})();

function isBase64Whitespace(code: number): boolean {
  return code === 9 || code === 10 || code === 13 || code === 32;
}

function toAscii(bytes: Uint8Array, start: number, end: number): string {
  let result = "";
  const limit = Math.min(end, bytes.length);
  for (let index = Math.max(0, start); index < limit; index += 1) {
    result += String.fromCharCode(bytes[index] ?? 0);
  }
  return result;
}

export function decodeBase64Prefix(
  base64: string | null | undefined,
  maxBytes = 16,
): Uint8Array | null {
  if (!base64) return null;
  const limit = Math.max(0, Math.floor(maxBytes));
  if (!limit) return null;

  const bytes: number[] = [];
  let buffer = 0;
  let bits = 0;

  for (let index = 0; index < base64.length && bytes.length < limit; index += 1) {
    const code = base64.charCodeAt(index);
    if (code === 61) break;
    if (isBase64Whitespace(code)) continue;
    const value = code < BASE64_VALUE_BY_CODE.length ? BASE64_VALUE_BY_CODE[code] : -1;
    if (value < 0) {
      return bytes.length > 0 ? Uint8Array.from(bytes) : null;
    }

    buffer = ((buffer << 6) | value) & 0xffffff;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((buffer >> bits) & 0xff);
    }
  }

  return bytes.length > 0 ? Uint8Array.from(bytes) : null;
}

export function detectImageMimeFromBytes(
  bytes: Uint8Array | null | undefined,
): string | null {
  if (!bytes || bytes.length < 2) return null;

  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    toAscii(bytes, 1, 4) === "PNG" &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  const gifMagic = toAscii(bytes, 0, 6);
  if (gifMagic === "GIF87a" || gifMagic === "GIF89a") {
    return "image/gif";
  }

  if (
    bytes.length >= 12 &&
    toAscii(bytes, 0, 4) === "RIFF" &&
    toAscii(bytes, 8, 12) === "WEBP"
  ) {
    return "image/webp";
  }

  if (toAscii(bytes, 0, 2) === "BM") {
    return "image/bmp";
  }

  if (
    (bytes[0] === 0x49 &&
      bytes[1] === 0x49 &&
      bytes[2] === 0x2a &&
      bytes[3] === 0x00) ||
    (bytes[0] === 0x4d &&
      bytes[1] === 0x4d &&
      bytes[2] === 0x00 &&
      bytes[3] === 0x2a)
  ) {
    return "image/tiff";
  }

  if (bytes.length >= 12 && toAscii(bytes, 4, 8) === "ftyp") {
    const brand = toAscii(bytes, 8, 12).toLowerCase();
    if (brand === "avif" || brand === "avis") return "image/avif";
    if (
      brand === "heic" ||
      brand === "heix" ||
      brand === "hevc" ||
      brand === "hevx" ||
      brand === "mif1" ||
      brand === "msf1"
    ) {
      return "image/heic";
    }
  }

  return null;
}

export function detectImageMimeFromBase64(
  base64: string | null | undefined,
): string | null {
  return detectImageMimeFromBytes(decodeBase64Prefix(base64, 16));
}

export function normalizeImageMime(mime: string | null | undefined): string | null {
  if (!mime) return null;
  const normalized = mime.split(";")[0]?.trim().toLowerCase();
  if (!normalized || !normalized.startsWith("image/")) return null;
  return normalized === "image/jpg" ? "image/jpeg" : normalized;
}

export function imageExtensionForMime(mime: string | null | undefined): string {
  const normalized = normalizeImageMime(mime);
  return (normalized ? EXTENSION_BY_MIME[normalized] : null) ?? ".jpg";
}

export function imageMimeFromFileName(
  nameOrUri: string | null | undefined,
): string | null {
  if (!nameOrUri) return null;
  const target = nameOrUri.split(/[?#]/, 1)[0] ?? "";
  const match = /\.([a-z0-9]+)$/i.exec(target);
  if (!match) return null;
  return MIME_BY_EXTENSION[match[1]?.toLowerCase() ?? ""] ?? null;
}

export type ParsedImageDataUri = {
  data: string;
  mimeType: string | null;
  isBase64: boolean;
};

export function parseImageDataUri(
  uri: string | null | undefined,
): ParsedImageDataUri | null {
  if (!uri || !/^data:/i.test(uri)) return null;

  const match = /^data:([^,]*),/i.exec(uri);
  if (!match) return null;

  const metadata = match[1] ?? "";
  const separator = metadata.indexOf(";");
  const declaredMime = separator >= 0 ? metadata.slice(0, separator) : metadata;
  const flags = separator >= 0 ? metadata.slice(separator + 1).split(";") : [];
  const commaIndex = uri.indexOf(",");

  return {
    data: commaIndex >= 0 ? uri.slice(commaIndex + 1) : "",
    mimeType: normalizeImageMime(declaredMime),
    isBase64: flags.some((flag) => flag.trim().toLowerCase() === "base64"),
  };
}

export function resolveImageMimeFromUri(uri: string | null | undefined): string {
  const parsed = parseImageDataUri(uri);
  if (parsed) {
    if (parsed.isBase64) {
      return detectImageMimeFromBase64(parsed.data) ?? parsed.mimeType ?? "image/jpeg";
    }
    return parsed.mimeType ?? "image/svg+xml";
  }

  return imageMimeFromFileName(uri) ?? "image/jpeg";
}

export function base64ByteLength(base64: string | null | undefined): number {
  if (!base64) return 0;
  const clean = base64.replace(/\s+/g, "");
  if (!clean) return 0;
  const padding = clean.endsWith("==") ? 2 : clean.endsWith("=") ? 1 : 0;
  return Math.max(0, Math.floor((clean.length * 3) / 4) - padding);
}

export type ImagePickResult =
  | { ok: true; images: PendingImageAttachment[] }
  | { ok: false; message: string };

export type ExistingImageState = number | readonly PendingImageAttachment[] | undefined;

export type PickedImageAsset = {
  uri: string;
  base64?: string | null;
  mimeType?: string | null;
  fileName?: string | null;
  width?: number | null;
  height?: number | null;
};

function createPendingImageId(): string {
  return `img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

function resolvePickedImageMime(
  asset: PickedImageAsset,
  base64: string,
): string {
  const detected = detectImageMimeFromBase64(base64);
  if (detected) return detected;

  // SVG (and other containers without a byte signature) can only be identified by the
  // declared type. Trust it instead of relabeling the bytes as JPEG, which the API rejects.
  const declared = normalizeImageMime(asset.mimeType);
  if (declared) return declared;

  return "image/jpeg";
}

function pendingImageBytes(image: PendingImageAttachment): number {
  if (
    typeof image.sizeBytes === "number" &&
    Number.isFinite(image.sizeBytes) &&
    image.sizeBytes > 0
  ) {
    return image.sizeBytes;
  }
  return base64ByteLength(image.data);
}

export function pickedFileToImageAsset(file: PickedFile): PickedImageAsset {
  const base64 = file.base64 ?? "";
  const mime =
    detectImageMimeFromBase64(base64) ?? normalizeImageMime(file.mimeType) ?? "image/png";
  const uri = base64 ? `data:${mime};base64,${base64}` : file.filePath ?? file.name;
  return {
    uri,
    base64: file.base64,
    mimeType: file.mimeType,
    fileName: file.name,
    width: file.width,
    height: file.height,
  };
}

export function fileBytesToBase64(input: Uint8Array | ArrayBuffer): string {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.length === 0) return "";
  const CHUNK_SIZE = 0x4000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += CHUNK_SIZE) {
    const slice = bytes.subarray(offset, offset + CHUNK_SIZE);
    parts.push(String.fromCharCode(...slice));
  }
  const binary = parts.join("");
  if (typeof btoa === "function") {
    return btoa(binary);
  }
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  throw new Error("Base64 encoding is not supported in this environment.");
}

export function dataUrlToPickedImageAsset(
  dataUrl: string | null | undefined,
  options?: {
    fileName?: string | null;
    width?: number | null;
    height?: number | null;
  },
): PickedImageAsset | null {
  const parsed = parseImageDataUri(dataUrl);
  if (!parsed || !parsed.isBase64) return null;
  const cleanBase64 = parsed.data.replace(/\s+/g, "");
  if (!cleanBase64) return null;
  const mimeType = detectImageMimeFromBase64(cleanBase64) ?? parsed.mimeType;
  if (!mimeType) return null;
  return {
    uri: `data:${mimeType};base64,${cleanBase64}`,
    base64: cleanBase64,
    mimeType,
    fileName: options?.fileName ?? undefined,
    width: options?.width ?? null,
    height: options?.height ?? null,
  };
}

export const MAX_PENDING_IMAGES = DEFAULT_CHAT_IMAGE_LIMITS.maxCount;

/**
 * 合并待发送图片：按 id 去重，current 优先。
 */
export function mergePendingImages(
  current: readonly PendingImageAttachment[],
  incoming: readonly PendingImageAttachment[],
  limit: number = MAX_PENDING_IMAGES,
): PendingImageAttachment[] {
  const merged: PendingImageAttachment[] = [];
  const seen = new Set<string>();

  for (const image of [...current, ...incoming]) {
    if (seen.has(image.id)) continue;
    if (merged.length >= limit) break;
    seen.add(image.id);
    merged.push(image);
  }

  return merged;
}

export function countExistingImages(existing: ExistingImageState): number {
  if (typeof existing === "number") {
    return Math.max(0, Math.floor(existing));
  }
  return existing?.length ?? 0;
}

export function sumPendingImageBytes(existing: ExistingImageState): number {
  if (typeof existing === "number") return 0;
  return (existing ?? []).reduce(
    (total, image) => total + pendingImageBytes(image),
    0,
  );
}

export function remainingImageSlots(
  existing: ExistingImageState,
  limits: ChatImageLimitConfig = DEFAULT_CHAT_IMAGE_LIMITS,
): number {
  return Math.max(0, limits.maxCount - countExistingImages(existing));
}

export function imageLimitMessage(
  limits: ChatImageLimitConfig = DEFAULT_CHAT_IMAGE_LIMITS,
): string {
  return `单条消息最多发送 ${limits.maxCount} 张图片。`;
}

export function toPendingImageAttachments(
  assets: readonly PickedImageAsset[],
  existing: ExistingImageState = [],
  limits: ChatImageLimitConfig = DEFAULT_CHAT_IMAGE_LIMITS,
): ImagePickResult {
  const existingCount = countExistingImages(existing);
  const remainingSlots = limits.maxCount - existingCount;
  if (remainingSlots <= 0) {
    return { ok: false, message: imageLimitMessage(limits) };
  }

  if (assets.length > remainingSlots) {
    return {
      ok: false,
      message: `单条消息最多发送 ${limits.maxCount} 张图片，当前还可添加 ${remainingSlots} 张。`,
    };
  }

  const maxImageBytes = Math.floor(limits.maxMb * 1024 * 1024);
  const maxTotalBytes = Math.floor(limits.maxTotalMb * 1024 * 1024);
  const maxEdge = Math.floor(limits.maxEdge);
  let totalBytes = sumPendingImageBytes(existing);
  const images: PendingImageAttachment[] = [];

  for (const asset of assets) {
    const data = asset.base64?.replace(/\s+/g, "") ?? "";
    if (!data) {
      return { ok: false, message: "无法读取所选图片数据，请重新选择。" };
    }

    const sizeBytes = base64ByteLength(data);
    if (sizeBytes > maxImageBytes) {
      return {
        ok: false,
        message: `单张图片体积超过 ${limits.maxMb}MB 上限，请重新选择或压缩后发送。`,
      };
    }

    const width = Math.max(0, Math.floor(asset.width ?? 0));
    const height = Math.max(0, Math.floor(asset.height ?? 0));
    if (width > maxEdge || height > maxEdge) {
      return {
        ok: false,
        message: `图片分辨率超过 ${limits.maxEdge} 像素上限，请重新选择或压缩后发送。`,
      };
    }

    totalBytes += sizeBytes;
    if (totalBytes > maxTotalBytes) {
      return {
        ok: false,
        message: `所有图片合计需 ≤ ${limits.maxTotalMb}MB，请重新选择或压缩后发送。`,
      };
    }

    images.push({
      id: createPendingImageId(),
      uri: asset.uri,
      mime: resolvePickedImageMime(asset, data),
      data,
      fileName: asset.fileName ?? undefined,
      sizeBytes,
    });
  }

  return { ok: true, images };
}
