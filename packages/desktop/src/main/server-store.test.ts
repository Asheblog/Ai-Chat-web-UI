import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildServerProfileId,
  clampWindowState,
  createDesktopStore,
  DEFAULT_DESKTOP_PREFERENCES,
  DEFAULT_WINDOW_HEIGHT,
  DEFAULT_WINDOW_WIDTH,
  normalizeDesktopPreferences,
  ServerStoreUnavailableError,
} from "./server-store";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "aichat-desktop-store-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe("server-store", () => {
  it("migrates legacy server.json once and never resurrects deleted profiles", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "server.json"),
      JSON.stringify({ origin: "http://192.168.1.25:3000", allowInsecure: true }),
      "utf8",
    );

    const store = createDesktopStore({ userDataDir: dir });
    const migrated = await store.loadServerProfiles();

    expect(migrated.profiles).toHaveLength(1);
    expect(migrated.profiles[0]).toMatchObject({
      id: buildServerProfileId("http://192.168.1.25:3000"),
      endpoint: "http://192.168.1.25:3000",
      allowInsecure: true,
      name: "192.168.1.25:3000",
    });
    expect(migrated.activeProfileId).toBe(migrated.profiles[0]!.id);

    // Confirm server-profiles.json was created on disk
    const persistedRaw = JSON.parse(
      await readFile(join(dir, "server-profiles.json"), "utf8"),
    ) as { profiles: unknown[] };
    expect(persistedRaw.profiles).toHaveLength(1);

    // Delete all profiles; legacy server.json still remains on disk
    await store.saveServerProfiles([], null);
    const afterDelete = await store.loadServerProfiles();
    expect(afterDelete).toEqual({ profiles: [], activeProfileId: null });
  });

  it("ignores legacy server.json when non-loopback HTTP lacks allowInsecure", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "server.json"),
      JSON.stringify({ origin: "http://192.168.1.25:3000", allowInsecure: false }),
      "utf8",
    );

    const store = createDesktopStore({ userDataDir: dir });
    const state = await store.loadServerProfiles();
    expect(state).toEqual({ profiles: [], activeProfileId: null });
  });

  it("persists multiple profiles and falls back activeProfileId when deleted", async () => {
    const dir = await makeTempDir();
    const store = createDesktopStore({ userDataDir: dir });

    await store.saveServerProfiles(
      [
        {
          id: "p1",
          name: "Primary",
          endpoint: "https://one.example.com/",
          lastConnectedAt: "2026-01-01T00:00:00.000Z",
        },
        {
          id: "p2",
          name: "Secondary",
          endpoint: "https://two.example.com/chat",
          lastConnectedAt: "2026-01-02T00:00:00.000Z",
        },
      ],
      "missing-id",
    );

    const loaded = await store.loadServerProfiles();
    expect(loaded.activeProfileId).toBe("p1");
    expect(loaded.profiles[0]?.endpoint).toBe("https://one.example.com");
    expect(loaded.profiles[1]?.endpoint).toBe("https://two.example.com/chat");
  });

  it("merges preferences safely with defaults", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "preferences.json"),
      JSON.stringify({
        themeMode: "dark",
        sendKeyMode: "ctrl_enter",
        desktopNotifications: false,
        defaultCotExpanded: true,
        unknownField: "ignored",
      }),
      "utf8",
    );

    const store = createDesktopStore({ userDataDir: dir });
    const prefs = await store.loadPreferences();

    expect(prefs).toEqual({
      ...DEFAULT_DESKTOP_PREFERENCES,
      themeMode: "dark",
      sendKeyMode: "ctrl_enter",
      desktopNotifications: false,
      defaultCotExpanded: true,
    });

    expect(normalizeDesktopPreferences({ themeMode: "invalid" as never }).themeMode).toBe(
      "system",
    );
  });

  it("defaults closeToTray to true and normalizes invalid values", async () => {
    expect(DEFAULT_DESKTOP_PREFERENCES.closeToTray).toBe(true);
    expect(normalizeDesktopPreferences(undefined).closeToTray).toBe(true);
    expect(normalizeDesktopPreferences({}).closeToTray).toBe(true);
    expect(
      normalizeDesktopPreferences({ closeToTray: "yes" as unknown as boolean }).closeToTray,
    ).toBe(true);
    expect(normalizeDesktopPreferences({ closeToTray: 1 as unknown as boolean }).closeToTray).toBe(
      true,
    );
    expect(normalizeDesktopPreferences({ closeToTray: false }).closeToTray).toBe(false);

    const dir = await makeTempDir();
    const store = createDesktopStore({ userDataDir: dir });
    // Missing preferences.json -> defaults, including close-to-tray on.
    expect((await store.loadPreferences()).closeToTray).toBe(true);

    // Persisting `false` must round-trip through disk.
    const saved = await store.savePreferences({
      ...DEFAULT_DESKTOP_PREFERENCES,
      closeToTray: false,
    });
    expect(saved.closeToTray).toBe(false);
    expect((await store.loadPreferences()).closeToTray).toBe(false);

    const persistedRaw = JSON.parse(
      await readFile(join(dir, "preferences.json"), "utf8"),
    ) as { closeToTray: boolean };
    expect(persistedRaw.closeToTray).toBe(false);
  });

  it("persists autoCheckUpdates preference and update state safely", async () => {
    expect(DEFAULT_DESKTOP_PREFERENCES.autoCheckUpdates).toBe(true);
    expect(normalizeDesktopPreferences(undefined).autoCheckUpdates).toBe(true);
    expect(normalizeDesktopPreferences({ autoCheckUpdates: false }).autoCheckUpdates).toBe(false);
    expect(
      normalizeDesktopPreferences({ autoCheckUpdates: "no" as unknown as boolean }).autoCheckUpdates,
    ).toBe(true);

    const dir = await makeTempDir();
    const store = createDesktopStore({ userDataDir: dir });
    expect(await store.loadUpdateState()).toEqual({ lastCheckedAt: null, skippedVersion: null });

    const saved = await store.saveUpdateState({
      lastCheckedAt: "2026-12-15T10:00:00.000Z",
      skippedVersion: "v2.4.0",
    });
    expect(saved).toEqual({
      lastCheckedAt: "2026-12-15T10:00:00.000Z",
      skippedVersion: "2.4.0",
    });
    expect(await store.loadUpdateState()).toEqual(saved);
  });

  it("merges partial update state writes without losing concurrent fields", async () => {
    const dir = await makeTempDir();
    const store = createDesktopStore({ userDataDir: dir });

    await store.saveUpdateState({ skippedVersion: "2.4.0" });
    const checked = await store.saveUpdateState({
      lastCheckedAt: "2026-12-15T10:00:00.000Z",
    });
    expect(checked).toEqual({
      lastCheckedAt: "2026-12-15T10:00:00.000Z",
      skippedVersion: "2.4.0",
    });

    const cleared = await store.saveUpdateState({ skippedVersion: null });
    expect(cleared).toEqual({
      lastCheckedAt: "2026-12-15T10:00:00.000Z",
      skippedVersion: null,
    });
  });

  it("clamps window state safely onto available display workAreas", async () => {
    const displays = [
      { workArea: { x: 0, y: 0, width: 1440, height: 900 } },
      { workArea: { x: 1440, y: 0, width: 1920, height: 1080 } },
    ];

    expect(clampWindowState(null, displays)).toEqual({
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
    });

    // Disconnected monitor off-screen coordinate -> clamped onto primary display
    expect(
      clampWindowState({ x: 9000, y: -500, width: 2000, height: 1200 }, displays),
    ).toEqual({
      width: 1440,
      height: 900,
      x: 0,
      y: 0,
    });

    // Valid position on secondary display -> clamped inside secondary display
    expect(
      clampWindowState({ x: 2500, y: 500, width: 1200, height: 800, isMaximized: true }, displays),
    ).toEqual({
      width: 1200,
      height: 800,
      x: 2160,
      y: 280,
      isMaximized: true,
    });

    const dir = await makeTempDir();
    const store = createDesktopStore({
      userDataDir: dir,
      getDisplays: () => [displays[0]!],
    });
    await store.saveWindowState({ x: -200, y: -50, width: 900, height: 650 });
    expect(await store.loadWindowState()).toEqual({
      x: 0,
      y: 0,
      width: 900,
      height: 650,
    });
  });

  it("throws ServerStoreUnavailableError when server-profiles.json is unreadable instead of returning empty profiles", async () => {
    const dir = await makeTempDir();
    // Directory at profiles path triggers EISDIR/EPERM read failure
    await mkdir(join(dir, "server-profiles.json"));

    const store = createDesktopStore({
      userDataDir: dir,
      retryDelaysMs: [0, 0, 0],
    });

    await expect(store.loadServerProfiles()).rejects.toBeInstanceOf(ServerStoreUnavailableError);
    await expect(store.getServerProfile("p1")).rejects.toBeInstanceOf(ServerStoreUnavailableError);
  });

  it("returns empty state without resurrecting legacy server.json when server-profiles.json is corrupt JSON", async () => {
    const dir = await makeTempDir();
    await writeFile(
      join(dir, "server.json"),
      JSON.stringify({ origin: "https://legacy.example.com" }),
      "utf8",
    );
    await writeFile(join(dir, "server-profiles.json"), "{broken-json", "utf8");

    const store = createDesktopStore({ userDataDir: dir });
    await expect(store.loadServerProfiles()).resolves.toEqual({
      profiles: [],
      activeProfileId: null,
    });
  });

  it("retries transient Windows EBUSY errors on read and atomic rename and returns sanitized saved state", async () => {
    const dir = await makeTempDir();
    let renameFailures = 2;
    let readFailures = 2;

    const renameSpy = vi.fn(async (oldPath: Parameters<typeof rename>[0], newPath: Parameters<typeof rename>[1]) => {
      if (renameFailures > 0) {
        renameFailures -= 1;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return rename(oldPath, newPath);
    });
    const readFileSpy = vi.fn(async (target: string, encoding: BufferEncoding) => {
      if (readFailures > 0) {
        readFailures -= 1;
        throw Object.assign(new Error("busy"), { code: "EBUSY" });
      }
      return readFile(target, encoding);
    });

    const store = createDesktopStore({
      userDataDir: dir,
      fsOps: {
        rename: renameSpy as typeof rename,
        readFile: readFileSpy,
      },
      retryDelaysMs: [0, 0, 0],
    });

    const saved = await store.saveServerProfiles(
      [
        {
          id: "p1",
          name: "Primary",
          endpoint: "https://one.example.com/",
          lastConnectedAt: "2026-01-01T00:00:00.000Z",
        },
      ],
      "p1",
    );
    expect(renameSpy).toHaveBeenCalledTimes(3);
    expect(saved.profiles[0]?.endpoint).toBe("https://one.example.com");

    const loaded = await store.loadServerProfiles();
    expect(readFileSpy).toHaveBeenCalledTimes(3);
    expect(loaded).toEqual(saved);
  });

  it("persists every stored profile and keeps the active profile across save and load", async () => {
    const dir = await makeTempDir();
    const store = createDesktopStore({ userDataDir: dir });

    const profiles = Array.from({ length: 55 }, (_, i) => ({
      id: `p-${i}`,
      name: `Server ${i}`,
      endpoint: `https://s${i}.example.com`,
      lastConnectedAt: "2026-01-01T00:00:00.000Z",
    }));

    const saved = await store.saveServerProfiles(profiles, "p-53");
    expect(saved.profiles.map((p) => p.id)).toEqual(profiles.map((p) => p.id));
    expect(saved.activeProfileId).toBe("p-53");

    const loaded = await store.loadServerProfiles();
    expect(loaded.profiles.map((p) => p.id)).toEqual(profiles.map((p) => p.id));
    expect(loaded.activeProfileId).toBe("p-53");
  });
});
