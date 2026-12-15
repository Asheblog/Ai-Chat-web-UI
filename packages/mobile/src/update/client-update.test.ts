import { beforeEach, describe, expect, it, vi } from "vitest";
import { Linking } from "react-native";

const asyncStorageMap = vi.hoisted(() => new Map<string, string>());

vi.mock("react-native", () => ({
  Platform: { OS: "android", Version: 35 },
  Linking: { openURL: vi.fn(async () => true) },
}));

vi.mock("expo-constants", () => ({
  default: { expoConfig: { version: "2.3.0" } },
}));

vi.mock("@react-native-async-storage/async-storage", () => ({
  default: {
    getItem: async (key: string) => asyncStorageMap.get(key) ?? null,
    setItem: async (key: string, value: string) => {
      asyncStorageMap.set(key, value);
    },
    removeItem: async (key: string) => {
      asyncStorageMap.delete(key);
    },
  },
}));

import { checkLatestClientUpdate, selectPlatformReleaseAsset } from "@aichat/shared/client-update";
import {
  checkMobileClientUpdate,
  openMobileUpdateUrl,
  resetMobileUpdateCacheForTest,
  skipMobileUpdateVersion,
} from "./client-update";
import { loadMobileUpdateState } from "../storage/update-state-storage";

function makeAndroidRelease(version = "2.4.0") {
  return {
    tag_name: `v${version}`,
    name: `AIChat v${version}`,
    body: `## v${version}\n\n- Android 在线更新检测与升级提示\n`,
    html_url: `https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v${version}`,
    published_at: "2026-12-15T06:00:00Z",
    draft: false,
    prerelease: false,
    assets: [
      {
        name: `aichat-mobile-${version}-android.apk`,
        browser_download_url: `https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v${version}/aichat-mobile-${version}-android.apk`,
        size: 64_500_000,
      },
      {
        name: `aichat-mobile-${version}-android.apk.sha256`,
        browser_download_url: `https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v${version}/aichat-mobile-${version}-android.apk.sha256`,
        size: 104,
      },
    ],
  };
}

beforeEach(() => {
  asyncStorageMap.clear();
  resetMobileUpdateCacheForTest();
  vi.clearAllMocks();
});

describe("mobile client-update", () => {
  it("selects Android APK and checksum asset", () => {
    const selected = selectPlatformReleaseAsset(makeAndroidRelease("2.4.0").assets, {
      version: "2.4.0",
      platform: "android",
    });
    expect(selected?.asset.name).toBe("aichat-mobile-2.4.0-android.apk");
    expect(selected?.checksumUrl).toContain("aichat-mobile-2.4.0-android.apk.sha256");
  });

  it("checks on Android, persists cooldown state, and respects autoCheckEnabled toggle", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify(makeAndroidRelease("2.4.0")), { status: 200 }),
    ) as unknown as typeof fetch;

    const first = await checkMobileClientUpdate({
      manual: false,
      autoCheckEnabled: true,
      platform: "android",
      currentVersion: "2.3.0",
      fetchFn,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });
    expect(first.checked).toBe(true);
    if (first.checked) {
      expect(first.result.status).toBe("update-available");
      expect(first.shouldPrompt).toBe(true);
      if (first.result.status === "update-available") {
        expect(first.result.update.assetName).toBe("aichat-mobile-2.4.0-android.apk");
      }
    }
    expect((await loadMobileUpdateState()).lastCheckedAt).toBe("2026-12-15T10:00:00.000Z");

    // Cooldown blocks second automatic check
    const cooldown = await checkMobileClientUpdate({
      manual: false,
      autoCheckEnabled: true,
      platform: "android",
      currentVersion: "2.3.0",
      fetchFn,
      now: () => new Date("2026-12-15T12:00:00.000Z"),
    });
    expect(cooldown.checked).toBe(false);
    if (!cooldown.checked) {
      expect(cooldown.skippedReason).toBe("cooldown");
    }
  });

  it("skips when autoCheckEnabled is false and skips auto-prompt for skipped version", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify(makeAndroidRelease("2.4.0")), { status: 200 }),
    ) as unknown as typeof fetch;

    const disabled = await checkMobileClientUpdate({
      manual: false,
      autoCheckEnabled: false,
      platform: "android",
      currentVersion: "2.3.0",
      fetchFn,
    });
    expect(disabled.checked).toBe(false);
    if (!disabled.checked) {
      expect(disabled.skippedReason).toBe("disabled");
    }
    expect(fetchFn).not.toHaveBeenCalled();

    const skipped = await skipMobileUpdateVersion("v2.4.0");
    expect(skipped.skippedVersion).toBe("2.4.0");

    const result = await checkMobileClientUpdate({
      manual: false,
      autoCheckEnabled: true,
      platform: "android",
      currentVersion: "2.3.0",
      fetchFn,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });
    expect(result.checked).toBe(true);
    if (result.checked) {
      expect(result.shouldPrompt).toBe(false);
    }
  });

  it("ignores auto check on iOS and allows trusted URL opening only", async () => {
    const fetchFn = vi.fn() as unknown as typeof fetch;
    const iosRes = await checkMobileClientUpdate({
      manual: false,
      autoCheckEnabled: true,
      platform: "ios",
      currentVersion: "2.3.0",
      fetchFn,
    });
    expect(iosRes.checked).toBe(false);
    if (!iosRes.checked) {
      expect(iosRes.skippedReason).toBe("unsupported-platform");
    }
    expect(fetchFn).not.toHaveBeenCalled();

    const openMock = vi.mocked(Linking.openURL);
    expect(
      await openMobileUpdateUrl(
        "https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v2.4.0",
      ),
    ).toBe(true);
    expect(openMock).toHaveBeenCalledTimes(1);

    expect(await openMobileUpdateUrl("https://evil.example.com/file.apk")).toBe(false);
    expect(await openMobileUpdateUrl("javascript:alert(1)")).toBe(false);
    expect(openMock).toHaveBeenCalledTimes(1);
  });

  it("manual check still runs when automatic checks are disabled", async () => {
    const fetchFn = vi.fn(async () =>
      new Response(JSON.stringify(makeAndroidRelease("2.4.0")), { status: 200 }),
    ) as unknown as typeof fetch;

    const result = await checkMobileClientUpdate({
      manual: true,
      autoCheckEnabled: false,
      platform: "android",
      currentVersion: "2.3.0",
      fetchFn,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(result.checked).toBe(true);
  });

  it("preserves a concurrent skipped version when an in-flight check finishes", async () => {
    const pendingResponse = Promise.withResolvers<Response>();
    const fetchFn = vi.fn(() => pendingResponse.promise) as unknown as typeof fetch;

    const checkPromise = checkMobileClientUpdate({
      manual: false,
      autoCheckEnabled: true,
      platform: "android",
      currentVersion: "2.3.0",
      fetchFn,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });
    await vi.waitFor(() => expect(fetchFn).toHaveBeenCalledTimes(1));

    expect((await skipMobileUpdateVersion("v2.4.0")).skippedVersion).toBe("2.4.0");
    pendingResponse.resolve(
      new Response(JSON.stringify(makeAndroidRelease("2.4.0")), { status: 200 }),
    );

    const result = await checkPromise;
    expect(result.checked).toBe(true);
    if (result.checked) {
      expect(result.shouldPrompt).toBe(false);
      expect(result.skippedVersion).toBe("2.4.0");
    }
    expect(await loadMobileUpdateState()).toEqual({
      lastCheckedAt: "2026-12-15T10:00:00.000Z",
      skippedVersion: "2.4.0",
    });
  });

  it("does not share an in-flight Android result with an iOS manual check", async () => {
    const release = makeAndroidRelease("2.4.0");
    release.assets.push({
      name: "aichat-mobile-2.4.0-ios-unsigned.ipa",
      browser_download_url:
        "https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v2.4.0/aichat-mobile-2.4.0-ios-unsigned.ipa",
      size: 70_000_000,
    });
    const pendingAndroid = Promise.withResolvers<Response>();
    const fetchAndroid = vi.fn(() => pendingAndroid.promise) as unknown as typeof fetch;
    const fetchIos = vi.fn(async () =>
      new Response(JSON.stringify(release), { status: 200 }),
    ) as unknown as typeof fetch;

    const androidPromise = checkMobileClientUpdate({
      manual: false,
      autoCheckEnabled: true,
      platform: "android",
      currentVersion: "2.3.0",
      fetchFn: fetchAndroid,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });
    await vi.waitFor(() => expect(fetchAndroid).toHaveBeenCalledTimes(1));

    let iosResult: Awaited<ReturnType<typeof checkMobileClientUpdate>> | undefined;
    const iosPromise = checkMobileClientUpdate({
      manual: true,
      platform: "ios",
      currentVersion: "2.3.0",
      fetchFn: fetchIos,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });
    void iosPromise.then((value) => {
      iosResult = value;
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const completedBeforeAndroid = iosResult;

    pendingAndroid.resolve(
      new Response(JSON.stringify(release), { status: 200 }),
    );
    const [androidResult, resolvedIosResult] = await Promise.all([
      androidPromise,
      iosPromise,
    ]);

    expect(fetchIos).toHaveBeenCalledTimes(1);
    expect(completedBeforeAndroid?.checked).toBe(true);
    expect(androidResult.checked).toBe(true);
    expect(resolvedIosResult.checked).toBe(true);
    if (androidResult.checked && androidResult.result.status === "update-available") {
      expect(androidResult.result.update.assetName).toBe("aichat-mobile-2.4.0-android.apk");
    }
    if (resolvedIosResult.checked && resolvedIosResult.result.status === "update-available") {
      expect(resolvedIosResult.result.update.assetName).toBe(
        "aichat-mobile-2.4.0-ios-unsigned.ipa",
      );
    }
  });
});

// Ensure `checkLatestClientUpdate` import is exercised in type-check and behavior
void checkLatestClientUpdate;
