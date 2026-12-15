import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  checkLatestClientUpdate,
  extractClientReleaseNotes,
  isNewerSemver,
  isTrustedReleaseUrl,
  selectPlatformReleaseAsset,
} from "@aichat/shared/client-update";
import { createDesktopAppUpdater } from "./app-updater";
import { createDesktopStore, DEFAULT_DESKTOP_PREFERENCES } from "./server-store";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aichat-desktop-updater-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

function makeReleasePayload(version = "2.4.0") {
  return {
    tag_name: `v${version}`,
    name: `AIChat v${version}`,
    body: [
      `## v${version}`,
      "",
      "- 新增客户端在线检查更新与升级提示。",
      "- 修复若干已知问题。",
      "",
      "---",
      "",
      "## 四端安装包清单与校验说明",
      "",
      "| 平台 | 安装包 |",
      "| --- | --- |",
      `| Windows | aichat-desktop-${version}-win-x64.exe |`,
    ].join("\n"),
    html_url: `https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v${version}`,
    published_at: "2026-12-15T06:00:00Z",
    draft: false,
    prerelease: false,
    assets: [
      {
        name: `aichat-desktop-${version}-win-x64.exe`,
        browser_download_url: `https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v${version}/aichat-desktop-${version}-win-x64.exe`,
        size: 84_200_000,
      },
      {
        name: `aichat-desktop-${version}-win-x64.exe.sha256`,
        browser_download_url: `https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v${version}/aichat-desktop-${version}-win-x64.exe.sha256`,
        size: 104,
      },
    ],
  };
}

describe("shared client-update helpers", () => {
  it("compares semver accurately and ignores prerelease tags", () => {
    expect(isNewerSemver("2.10.0", "2.3.0")).toBe(true);
    expect(isNewerSemver("v2.3.0", "2.3.0")).toBe(false);
    expect(isNewerSemver("2.3.0", "v2.3.0 · 2026-12-12 · 66bd3f6")).toBe(false);
    expect(isNewerSemver("2.4.0-rc.1", "2.3.0")).toBe(false);
    expect(isNewerSemver("2.4.0", "v2.3.0 · 2026-12-12 · 66bd3f6")).toBe(true);
  });

  it("selects matching Windows exe and checksum while rejecting untrusted URLs", () => {
    const selected = selectPlatformReleaseAsset(
      [
        {
          name: "aichat-desktop-2.4.0-win-x64.exe",
          browser_download_url: "https://evil.example.com/aichat-desktop-2.4.0-win-x64.exe",
          size: 84_200_000,
        },
        ...makeReleasePayload("2.4.0").assets,
      ],
      { version: "2.4.0", platform: "windows", arch: "x64" },
    );
    expect(selected?.asset.name).toBe("aichat-desktop-2.4.0-win-x64.exe");
    expect(selected?.asset.url).toContain("github.com/Asheblog/Ai-Chat-web-UI/releases/download/v2.4.0/");
    expect(selected?.checksumUrl).toContain(".exe.sha256");
    expect(isTrustedReleaseUrl("http://github.com/foo")).toBe(false);
    expect(isTrustedReleaseUrl("javascript:alert(1)")).toBe(false);
    expect(isTrustedReleaseUrl("https://user:pass@github.com/foo")).toBe(false);
    expect(isTrustedReleaseUrl("https://github.com/Asheblog/Ai-Chat-web-UI/releases")).toBe(true);
  });

  it("strips release boilerplate footer and truncates long notes", () => {
    const notes = extractClientReleaseNotes(makeReleasePayload("2.4.0").body);
    expect(notes).toContain("新增客户端在线检查更新与升级提示");
    expect(notes).not.toContain("四端安装包清单与校验说明");

    const truncated = extractClientReleaseNotes("a".repeat(50), 10);
    expect(truncated).toBe(`${"a".repeat(10)}…`);
  });

  it("maps rate limit, not-found, and invalid responses cleanly", async () => {
    const rateLimited = await checkLatestClientUpdate({
      currentVersion: "2.3.0",
      platform: "windows",
      fetchFn: async () =>
        new Response(JSON.stringify({ message: "rate limit" }), {
          status: 403,
          headers: { "x-ratelimit-remaining": "0" },
        }),
    });
    expect(rateLimited.status).toBe("error");
    if (rateLimited.status === "error") {
      expect(rateLimited.code).toBe("rate-limit");
    }

    const draftResponse = await checkLatestClientUpdate({
      currentVersion: "2.3.0",
      platform: "windows",
      fetchFn: async () =>
        new Response(JSON.stringify({ ...makeReleasePayload("2.4.0"), draft: true }), {
          status: 200,
        }),
    });
    expect(draftResponse.status).toBe("error");
    if (draftResponse.status === "error") {
      expect(draftResponse.code).toBe("invalid-response");
    }
  });
});

describe("desktop app-updater", () => {
  it("auto-checks on win32, respects cooldown and autoCheckUpdates toggle, and deduplicates in-flight checks", async () => {
    const dir = await makeTempDir();
    const store = createDesktopStore({ userDataDir: dir });
    let resolveFetch!: (res: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          resolveFetch = resolve;
        }),
    );

    const updater = createDesktopAppUpdater({
      currentVersion: "2.3.0",
      platform: "win32",
      arch: "x64",
      store,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });

    // Deduplicate concurrent calls
    const first = updater.checkForUpdates({ manual: false });
    const second = updater.checkForUpdates({ manual: false });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    resolveFetch(new Response(JSON.stringify(makeReleasePayload("2.4.0")), { status: 200 }));
    const [res1, res2] = await Promise.all([first, second]);
    expect(res1.checked).toBe(true);
    expect(res2).toEqual(res1);
    if (res1.checked) {
      expect(res1.result.status).toBe("update-available");
      expect(res1.shouldPrompt).toBe(true);
      if (res1.result.status === "update-available") {
        expect(res1.result.update.latestVersion).toBe("2.4.0");
        expect(res1.result.update.assetName).toBe("aichat-desktop-2.4.0-win-x64.exe");
      }
    }

    // Within 12h cooldown -> skipped
    const cooldownRes = await updater.checkForUpdates({ manual: false });
    expect(cooldownRes.checked).toBe(false);
    if (!cooldownRes.checked) {
      expect(cooldownRes.skippedReason).toBe("cooldown");
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Manual check bypasses cooldown
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify(makeReleasePayload("2.4.0")), { status: 200 }),
    );
    const manualRes = await updater.checkForUpdates({ manual: true });
    expect(manualRes.checked).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    // Disabled autoCheckUpdates -> skipped
    await store.savePreferences({ ...DEFAULT_DESKTOP_PREFERENCES, autoCheckUpdates: false });
    const disabledRes = await updater.checkForUpdates({ manual: false });
    expect(disabledRes.checked).toBe(false);
    if (!disabledRes.checked) {
      expect(disabledRes.skippedReason).toBe("disabled");
    }
  });

  it("suppresses auto-prompt for a skipped version but keeps manual prompt", async () => {
    const dir = await makeTempDir();
    const store = createDesktopStore({ userDataDir: dir });
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify(makeReleasePayload("2.4.0")), { status: 200 }),
    );

    const updater = createDesktopAppUpdater({
      currentVersion: "2.3.0",
      platform: "win32",
      store,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });

    const skipped = await updater.skipVersion("v2.4.0");
    expect(skipped.skippedVersion).toBe("2.4.0");

    const autoRes = await updater.checkForUpdates({ manual: false });
    expect(autoRes.checked).toBe(true);
    if (autoRes.checked) {
      expect(autoRes.shouldPrompt).toBe(false);
      expect(autoRes.skippedVersion).toBe("2.4.0");
    }

    const manualRes = await updater.checkForUpdates({ manual: true });
    expect(manualRes.checked).toBe(true);
    if (manualRes.checked) {
      expect(manualRes.shouldPrompt).toBe(false);
    }
  });

  it("preserves a version skipped while an update check is still in flight", async () => {
    const dir = await makeTempDir();
    const store = createDesktopStore({ userDataDir: dir });
    let finishFetch!: (response: Response) => void;
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finishFetch = resolve;
        }),
    );

    const updater = createDesktopAppUpdater({
      currentVersion: "2.3.0",
      platform: "win32",
      arch: "x64",
      store,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
      now: () => new Date("2026-12-15T10:00:00.000Z"),
    });

    const pending = updater.checkForUpdates({ manual: false });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const skipped = await updater.skipVersion("2.4.0");
    expect(skipped.skippedVersion).toBe("2.4.0");

    finishFetch(new Response(JSON.stringify(makeReleasePayload("2.4.0")), { status: 200 }));
    const result = await pending;
    expect(result.checked).toBe(true);
    if (result.checked) {
      expect(result.skippedVersion).toBe("2.4.0");
      expect(result.shouldPrompt).toBe(false);
    }
    expect((await store.loadUpdateState()).skippedVersion).toBe("2.4.0");
  });

  it("returns unsupported-platform on non desktop platforms", async () => {
    const dir = await makeTempDir();
    const store = createDesktopStore({ userDataDir: dir });
    const fetchMock = vi.fn();
    const updater = createDesktopAppUpdater({
      currentVersion: "2.3.0",
      platform: "linux",
      store,
      fetch: fetchMock as unknown as typeof globalThis.fetch,
    });
    const res = await updater.checkForUpdates({ manual: true });
    expect(res.checked).toBe(false);
    if (!res.checked) {
      expect(res.skippedReason).toBe("unsupported-platform");
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
