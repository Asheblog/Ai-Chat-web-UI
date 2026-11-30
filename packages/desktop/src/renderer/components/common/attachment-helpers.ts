import { fileBytesToBase64, type PickedImageAsset } from "../../domain/image-attachment";

export function unwrapMediaUrl(url: string): string {
  if (!url) return "";
  if (url.startsWith("aichat-media://")) {
    try {
      const parsed = new URL(url);
      const inner = parsed.searchParams.get("url");
      if (inner) return inner;
    } catch {
      return url;
    }
  }
  return url;
}

async function readImageDimensions(dataUrl: string): Promise<{ width?: number; height?: number }> {
  if (typeof Image === "undefined") return {};
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      resolve({
        width: img.naturalWidth || undefined,
        height: img.naturalHeight || undefined,
      });
    };
    img.onerror = () => resolve({});
    img.src = dataUrl;
  });
}

export async function browserFileToImageAsset(file: File): Promise<PickedImageAsset> {
  const buffer = await file.arrayBuffer();
  const base64 = fileBytesToBase64(buffer);
  const mime = file.type || "image/png";
  const uri = `data:${mime};base64,${base64}`;
  const dims = await readImageDimensions(uri);
  return {
    uri,
    base64,
    mimeType: mime,
    fileName: file.name,
    width: dims.width ?? null,
    height: dims.height ?? null,
  };
}

export async function browserFileToUploadInput(file: File): Promise<{
  name: string;
  mimeType: string;
  bytes: Uint8Array;
}> {
  const buffer = await file.arrayBuffer();
  return {
    name: file.name || "file",
    mimeType: file.type || "application/octet-stream",
    bytes: new Uint8Array(buffer),
  };
}
