import { describe, expect, it } from "vitest";

import type { PendingImageAttachment } from "../../shared/types";
import {
  base64ByteLength,
  countExistingImages,
  dataUrlToPickedImageAsset,
  detectImageMimeFromBase64,
  fileBytesToBase64,
  imageExtensionForMime,
  imageMimeFromFileName,
  MAX_PENDING_IMAGES,
  mergePendingImages,
  normalizeImageMime,
  parseImageDataUri,
  pickedFileToImageAsset,
  remainingImageSlots,
  resolveImageMimeFromUri,
  sumPendingImageBytes,
  toPendingImageAttachments,
  type PickedImageAsset,
} from "./image-attachment";

const LIMITS = {
  maxCount: 4,
  maxMb: 1,
  maxEdge: 100,
  maxTotalMb: 2,
};

const JPEG_BASE64 = "/9j/4AAQSkZJRgABAQAAAQ==";

function makeAsset(overrides: Partial<PickedImageAsset> = {}): PickedImageAsset {
  return {
    uri: "file:///cache/picked-image",
    base64: JPEG_BASE64,
    mimeType: "image/png",
    fileName: "picked.png",
    width: 50,
    height: 50,
    ...overrides,
  };
}

function makeExisting(sizeBytes: number): PendingImageAttachment {
  return {
    id: "existing-image",
    uri: "file:///cache/existing",
    mime: "image/jpeg",
    data: "",
    sizeBytes,
  };
}

describe("桌面端图片附件校验、格式识别与合并 (image-attachment)", () => {
  it("从 base64 文件签名识别常见图片格式", () => {
    expect(detectImageMimeFromBase64("/9j/4AAQSkZJRgABAQAAAQ==")).toBe("image/jpeg");
    expect(detectImageMimeFromBase64("iVBORw0KGgoAAAANSUhEUg==")).toBe("image/png");
    expect(detectImageMimeFromBase64("R0lGODlhAQABAAAAAAA=")).toBe("image/gif");
    expect(detectImageMimeFromBase64("UklGRhoAAABXRUJQVlA4IA==")).toBe("image/webp");
    expect(detectImageMimeFromBase64("Qk0AAAAAAAAAAAAA")).toBe("image/bmp");
    expect(detectImageMimeFromBase64("AAAAGGZ0eXBoZWlj")).toBe("image/heic");
    expect(detectImageMimeFromBase64("SUkqAAgAAAA=")).toBe("image/tiff");
    expect(detectImageMimeFromBase64("")).toBeNull();
    expect(detectImageMimeFromBase64("AAAA")).toBeNull();
  });

  it("按解码后真实字节数计算体积并规范化 MIME 与扩展名", () => {
    expect(base64ByteLength(JPEG_BASE64)).toBe(16);
    expect(base64ByteLength("QUJD")).toBe(3);
    expect(base64ByteLength("QUJDRA==")).toBe(4);
    expect(base64ByteLength("")).toBe(0);

    expect(normalizeImageMime(" Image/PNG; charset=binary ")).toBe("image/png");
    expect(normalizeImageMime("image/jpg")).toBe("image/jpeg");
    expect(normalizeImageMime("text/plain")).toBeNull();

    expect(imageExtensionForMime("image/jpeg")).toBe(".jpg");
    expect(imageExtensionForMime("image/png")).toBe(".png");
    expect(imageExtensionForMime("application/octet-stream")).toBe(".jpg");

    expect(imageMimeFromFileName("file:///cache/photo.PNG?x=1")).toBe("image/png");
    expect(imageMimeFromFileName("https://host/no-extension")).toBeNull();

    const jpegDataUri = `data:image/png;base64,${JPEG_BASE64}`;
    expect(parseImageDataUri(jpegDataUri)?.isBase64).toBe(true);
    expect(resolveImageMimeFromUri(jpegDataUri)).toBe("image/jpeg");
  });

  it("按 base64 实际格式修正 MIME，并写入真实字节数", () => {
    const result = toPendingImageAttachments([makeAsset()], [], LIMITS);

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.images).toHaveLength(1);
    expect(result.images[0]?.mime).toBe("image/jpeg");
    expect(result.images[0]?.sizeBytes).toBe(16);
    expect(result.images[0]?.data).toBe(JPEG_BASE64);
  });

  it("使用共享上限：数量、单张体积、边长与合计体积", () => {
    expect(
      toPendingImageAttachments(
        Array.from({ length: 5 }, () => makeAsset()),
        [],
        LIMITS,
      ),
    ).toEqual({
      ok: false,
      message: "单条消息最多发送 4 张图片，当前还可添加 4 张。",
    });

    expect(
      toPendingImageAttachments(
        [makeAsset()],
        Array.from({ length: 4 }, (_, index) => ({
          ...makeExisting(1),
          id: `existing-${index}`,
        })),
        LIMITS,
      ),
    ).toEqual({ ok: false, message: "单条消息最多发送 4 张图片。" });

    expect(
      toPendingImageAttachments([makeAsset()], [], { ...LIMITS, maxMb: 0.000001 }),
    ).toEqual({
      ok: false,
      message: "单张图片体积超过 0.000001MB 上限，请重新选择或压缩后发送。",
    });

    expect(
      toPendingImageAttachments([makeAsset({ width: 101 })], [], LIMITS),
    ).toEqual({
      ok: false,
      message: "图片分辨率超过 100 像素上限，请重新选择或压缩后发送。",
    });

    const totalBytes = 2 * 1024 * 1024;
    expect(
      toPendingImageAttachments([makeAsset()], [makeExisting(totalBytes)], LIMITS),
    ).toEqual({
      ok: false,
      message: "所有图片合计需 ≤ 2MB，请重新选择或压缩后发送。",
    });
  });

  it("已有图片计入数量与总体积，缺失 base64 报错", () => {
    expect(countExistingImages(3)).toBe(3);
    expect(countExistingImages([makeExisting(1)])).toBe(1);
    expect(remainingImageSlots(3, LIMITS)).toBe(1);
    expect(sumPendingImageBytes([makeExisting(1024)])).toBe(1024);
    expect(
      sumPendingImageBytes([{ id: "no-size", uri: "", mime: "image/jpeg", data: JPEG_BASE64 }]),
    ).toBe(16);
    expect(toPendingImageAttachments([makeAsset({ base64: null })], [], LIMITS)).toEqual({
      ok: false,
      message: "无法读取所选图片数据，请重新选择。",
    });
  });

  it("桌面端剪贴板/拖拽与 PickedFile 转换及 mergePendingImages 去重限流", () => {
    const pngBytes = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
    const b64 = fileBytesToBase64(pngBytes);
    expect(detectImageMimeFromBase64(b64)).toBe("image/png");
    expect(fileBytesToBase64(new Uint8Array(0))).toBe("");

    // 大数组分块编码不溢出调用栈
    const large = new Uint8Array(100_000).fill(0x41);
    expect(base64ByteLength(fileBytesToBase64(large))).toBe(100_000);

    const fromDataUrl = dataUrlToPickedImageAsset(`data:image/png;base64,${JPEG_BASE64}`, {
      fileName: "paste.jpg",
      width: 64,
      height: 64,
    });
    expect(fromDataUrl).toEqual({
      uri: `data:image/jpeg;base64,${JPEG_BASE64}`,
      base64: JPEG_BASE64,
      mimeType: "image/jpeg",
      fileName: "paste.jpg",
      width: 64,
      height: 64,
    });
    expect(dataUrlToPickedImageAsset("data:text/plain;base64,SGVsbG8=")).toBeNull();
    expect(dataUrlToPickedImageAsset("https://example.com/a.png")).toBeNull();
    expect(dataUrlToPickedImageAsset("data:image/png;base64,")).toBeNull();

    const picked = pickedFileToImageAsset({
      name: "shot.png",
      mimeType: "image/png",
      sizeBytes: 16,
      base64: JPEG_BASE64,
      width: 40,
      height: 40,
    });
    expect(picked.uri).toBe(`data:image/jpeg;base64,${JPEG_BASE64}`);

    const img = (id: string): PendingImageAttachment => ({
      id,
      uri: `file:///${id}.jpg`,
      mime: "image/jpeg",
      data: "AAAA",
    });
    expect(MAX_PENDING_IMAGES).toBe(8);
    expect(
      mergePendingImages([img("new"), img("shared")], [img("shared"), img("old")]).map(
        (item) => item.id,
      ),
    ).toEqual(["new", "shared", "old"]);
    expect(
      mergePendingImages([img("a"), img("b"), img("c")], [img("d"), img("e")], 4).map(
        (item) => item.id,
      ),
    ).toEqual(["a", "b", "c", "d"]);
  });

  it("保留无文件签名图片（SVG）的声明 MIME，不再伪装成 JPEG", () => {
    const svgBase64 = Buffer.from(
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>',
      "utf8",
    ).toString("base64");

    const result = toPendingImageAttachments(
      [makeAsset({ base64: svgBase64, mimeType: "image/svg+xml", fileName: "icon.svg" })],
      [],
      LIMITS,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.images[0]?.mime).toBe("image/svg+xml");
  });

  it("声明 MIME 缺失且无文件签名时仍回退 JPEG", () => {
    const result = toPendingImageAttachments(
      [makeAsset({ base64: "QUJD", mimeType: null })],
      [],
      LIMITS,
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.images[0]?.mime).toBe("image/jpeg");
  });
});
