import { beforeEach, describe, expect, it, vi } from "vitest";

const fsState = vi.hoisted(() => {
  class MockFile {
    exists = true;
    lastModified: number | null = null;
    modificationTime: number | null = null;
    deleted = false;
    constructor(
      public uri: string,
      public name = uri.split("/").pop() ?? "",
      opts?: { exists?: boolean; lastModified?: number | null },
    ) {
      if (opts?.exists !== undefined) this.exists = opts.exists;
      if (opts?.lastModified !== undefined) this.lastModified = opts.lastModified;
    }
    create = vi.fn();
    write = vi.fn();
    delete = vi.fn(() => {
      this.deleted = true;
      this.exists = false;
    });
    info = vi.fn(() => ({
      exists: this.exists,
      uri: this.uri,
      modificationTime: this.lastModified ?? undefined,
    }));
  }

  class MockDirectory {
    exists = true;
    constructor(
      public uri: string,
      public name = uri.split("/").filter(Boolean).pop() ?? "",
      private entries: Array<MockDirectory | MockFile> = [],
    ) {}
    list = vi.fn(() => this.entries);
    setEntries(entries: Array<MockDirectory | MockFile>) {
      this.entries = entries;
    }
  }

  const cacheDir = new MockDirectory("file:///app/cache/", "cache");
  const downloadFileAsync = vi.fn();
  const assetCreate = vi.fn();
  const shareAsync = vi.fn();
  const isAvailableAsync = vi.fn();
  const requestMediaPermissionsAsync = vi.fn();

  return {
    MockFile,
    MockDirectory,
    cacheDir,
    downloadFileAsync,
    assetCreate,
    shareAsync,
    isAvailableAsync,
    requestMediaPermissionsAsync,
  };
});

vi.mock("expo-file-system", () => {
  class FileProxy extends fsState.MockFile {
    constructor(...uris: Array<string | { uri: string }>) {
      const parts = uris.map((part) => (typeof part === "string" ? part : part.uri));
      const joined =
        parts.length === 1
          ? parts[0]!
          : `${parts[0]!.replace(/\/+$/, "")}/${parts.slice(1).join("/")}`;
      super(joined);
    }
    static downloadFileAsync = fsState.downloadFileAsync;
  }

  return {
    File: FileProxy,
    Directory: fsState.MockDirectory,
    Paths: { cache: fsState.cacheDir },
  };
});

vi.mock("expo-document-picker", () => ({
  getDocumentAsync: vi.fn(),
}));
vi.mock("expo-image-picker", () => ({
  requestCameraPermissionsAsync: vi.fn(),
  launchCameraAsync: vi.fn(),
  requestMediaLibraryPermissionsAsync: vi.fn(),
  launchImageLibraryAsync: vi.fn(),
}));
vi.mock("expo-media-library", () => ({
  requestPermissionsAsync: fsState.requestMediaPermissionsAsync,
  Asset: { create: fsState.assetCreate },
}));
vi.mock("expo-sharing", () => ({
  isAvailableAsync: fsState.isAvailableAsync,
  shareAsync: fsState.shareAsync,
}));

import {
  CACHE_TEMP_FILE_TTL_MS,
  cleanupPickedCacheFile,
  cleanupStaleMediaCacheFiles,
  resolveMediaAuthHeaders,
  saveImageToLibrary,
  shareImageFile,
} from "./media";

describe("mobile native media auth & cache cleanup", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    fsState.cacheDir.setEntries([]);
    fsState.requestMediaPermissionsAsync.mockResolvedValue({ granted: true });
    fsState.isAvailableAsync.mockResolvedValue(true);
    fsState.assetCreate.mockResolvedValue({});
    fsState.shareAsync.mockResolvedValue(undefined);
  });

  it("attaches Authorization header only for same-origin media downloads", async () => {
    expect(
      resolveMediaAuthHeaders("https://chat.example.com/chat-images/1.png", {
        authToken: "secret-jwt",
        endpoint: "https://chat.example.com/sub",
      }),
    ).toEqual({ Authorization: "Bearer secret-jwt" });

    expect(
      resolveMediaAuthHeaders("https://cdn.other.com/pic.png", {
        authToken: "secret-jwt",
        endpoint: "https://chat.example.com",
      }),
    ).toBeUndefined();

    const downloaded = new fsState.MockFile("file:///app/cache/aichat-img-1-abc.png");
    fsState.downloadFileAsync.mockResolvedValueOnce(downloaded);

    await expect(
      saveImageToLibrary("https://chat.example.com/chat-images/1.png", {
        authToken: "secret-jwt",
        endpoint: "https://chat.example.com",
      }),
    ).resolves.toEqual({ ok: true });

    expect(fsState.downloadFileAsync).toHaveBeenCalledWith(
      "https://chat.example.com/chat-images/1.png",
      expect.objectContaining({ uri: expect.stringContaining("file:///app/cache/aichat-img-") }),
      expect.objectContaining({
        idempotent: true,
        headers: { Authorization: "Bearer secret-jwt" },
      }),
    );
    // saveImageToLibrary cleans up its temporary cache file after MediaLibrary finishes copying
    expect(downloaded.delete).toHaveBeenCalledTimes(1);

    // Cross-origin download must not include Authorization header
    const crossOriginFile = new fsState.MockFile("file:///app/cache/aichat-img-2-def.png");
    fsState.downloadFileAsync.mockResolvedValueOnce(crossOriginFile);
    await saveImageToLibrary("https://cdn.other.com/pic.png", {
      authToken: "secret-jwt",
      endpoint: "https://chat.example.com",
    });
    expect(fsState.downloadFileAsync).toHaveBeenLastCalledWith(
      "https://cdn.other.com/pic.png",
      expect.any(Object),
      { idempotent: true },
    );
  });

  it("protects currently shared image files from cleanup while sweeping expired cache files", async () => {
    const now = 10_000_000;
    const sharedFile = new fsState.MockFile(
      "file:///app/cache/aichat-img-active-share.png",
      "aichat-img-active-share.png",
      { lastModified: now - CACHE_TEMP_FILE_TTL_MS * 2 },
    );
    fsState.downloadFileAsync.mockResolvedValueOnce(sharedFile);

    await expect(
      shareImageFile("https://chat.example.com/chat-images/share.png", {
        authToken: "secret-jwt",
        endpoint: "https://chat.example.com",
      }),
    ).resolves.toEqual({ ok: true });
    expect(sharedFile.delete).not.toHaveBeenCalled();

    const expiredImg = new fsState.MockFile(
      "file:///app/cache/aichat-img-old.png",
      "aichat-img-old.png",
      { lastModified: now - CACHE_TEMP_FILE_TTL_MS - 1 },
    );
    const freshImg = new fsState.MockFile(
      "file:///app/cache/aichat-img-fresh.png",
      "aichat-img-fresh.png",
      { lastModified: now - 1000 },
    );
    const unrelatedFile = new fsState.MockFile(
      "file:///app/cache/keep-me.db",
      "keep-me.db",
      { lastModified: 1 },
    );
    const expiredDoc = new fsState.MockFile(
      "file:///app/cache/DocumentPicker/old-doc.pdf",
      "old-doc.pdf",
      { lastModified: now - CACHE_TEMP_FILE_TTL_MS - 1 },
    );
    const freshDoc = new fsState.MockFile(
      "file:///app/cache/DocumentPicker/new-doc.pdf",
      "new-doc.pdf",
      { lastModified: now - 500 },
    );
    const docDir = new fsState.MockDirectory("file:///app/cache/DocumentPicker/", "DocumentPicker", [
      expiredDoc,
      freshDoc,
    ]);
    fsState.cacheDir.setEntries([sharedFile, expiredImg, freshImg, unrelatedFile, docDir]);

    const removed = cleanupStaleMediaCacheFiles({ now });
    expect(removed).toBe(2);
    expect(expiredImg.deleted).toBe(true);
    expect(expiredDoc.deleted).toBe(true);
    expect(sharedFile.deleted).toBe(false);
    expect(freshImg.deleted).toBe(false);
    expect(freshDoc.deleted).toBe(false);
    expect(unrelatedFile.deleted).toBe(false);
  });

  it("分享失败后释放临时文件保护，使其能被后续清理回收", async () => {
    const now = 40_000_000;
    const failedShareFile = new fsState.MockFile(
      "file:///app/cache/aichat-img-failed-share.png",
      "aichat-img-failed-share.png",
      { lastModified: now - CACHE_TEMP_FILE_TTL_MS * 2 },
    );
    fsState.downloadFileAsync.mockResolvedValueOnce(failedShareFile);
    fsState.shareAsync.mockRejectedValueOnce(new Error("分享失败"));

    await expect(
      shareImageFile("https://chat.example.com/chat-images/failed.png", {
        authToken: "secret-jwt",
        endpoint: "https://chat.example.com",
      }),
    ).resolves.toMatchObject({ ok: false });

    // 失败时没有任何外部应用持有这份文件，不能再永久跳过清理。
    expect(failedShareFile.deleted).toBe(false);
    fsState.cacheDir.setEntries([failedShareFile]);
    expect(cleanupStaleMediaCacheFiles({ now })).toBe(1);
    expect(failedShareFile.deleted).toBe(true);
  });

  it("cleanupPickedCacheFile only removes files inside Paths.cache", () => {
    expect(cleanupPickedCacheFile("content://media/external/file/42")).toBe(false);
    expect(cleanupPickedCacheFile("file:///other/dir/report.pdf")).toBe(false);
    expect(cleanupPickedCacheFile("file:///app/cache/DocumentPicker/picked.pdf")).toBe(true);
  });
});
