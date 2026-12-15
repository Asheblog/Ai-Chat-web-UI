import { describe, expect, it, vi } from "vitest";
import { IPC_CHANNELS, type DesktopBridge } from "../shared/ipc-contract";

let exposedBridge: DesktopBridge | null = null;
const invokeMock = vi.fn();

vi.mock("electron", () => ({
  contextBridge: {
    exposeInMainWorld: (_key: string, api: DesktopBridge) => {
      exposedBridge = api;
    },
  },
  ipcRenderer: {
    invoke: invokeMock,
    on: vi.fn(),
    removeListener: vi.fn(),
  },
}));

describe("preload bridge", () => {
  it("resolves media URLs via aichat-media:// while preserving data: and blob:", async () => {
    await import("../preload/index");
    expect(exposedBridge).not.toBeNull();
    const resolve = exposedBridge!.api.resolveMediaUrl;

    expect(resolve("p1", "", "https://chat.example.com")).toBe("");
    expect(resolve("p1", "data:image/png;base64,AAA", "https://chat.example.com")).toBe(
      "data:image/png;base64,AAA",
    );
    expect(resolve("p1", "blob:http://localhost/123", "https://chat.example.com")).toBe(
      "blob:http://localhost/123",
    );
    expect(resolve("p1", "javascript:alert(1)", "https://chat.example.com")).toBe("");

    expect(
      resolve("p1", "/api/artifacts/1/download?exp=1&sig=2", "https://chat.example.com/sub/"),
    ).toBe(
      `aichat-media://asset?profileId=p1&url=${encodeURIComponent("https://chat.example.com/sub/api/artifacts/1/download?exp=1&sig=2")}`,
    );

    expect(
      resolve("p1", "https://cdn.example.com/pic.png", "https://chat.example.com"),
    ).toBe(
      `aichat-media://asset?profileId=p1&url=${encodeURIComponent("https://cdn.example.com/pic.png")}`,
    );

    expect(
      resolve("p1", "/chat-images/avatar.png", "https://chat.example.com", "u2-e5"),
    ).toBe(
      `aichat-media://asset?profileId=p1&url=${encodeURIComponent("https://chat.example.com/chat-images/avatar.png")}&authEpoch=u2-e5`,
    );
  });

  it("exposes auth.getCredentialStatus, auth.ensureFreshSession, and auth.clearSessionCache over IPC", async () => {
    await import("../preload/index");
    expect(exposedBridge).not.toBeNull();

    await exposedBridge!.auth.getCredentialStatus("p1");
    expect(invokeMock).toHaveBeenCalledWith(IPC_CHANNELS.AUTH_GET_CREDENTIAL_STATUS, "p1");

    await exposedBridge!.auth.ensureFreshSession("p1");
    expect(invokeMock).toHaveBeenCalledWith(IPC_CHANNELS.AUTH_ENSURE_FRESH_SESSION, "p1");

    await exposedBridge!.auth.clearSessionCache?.();
    expect(invokeMock).toHaveBeenCalledWith(IPC_CHANNELS.AUTH_CLEAR_SESSION_CACHE);
  });

  it("exposes app.checkForUpdates and app.skipUpdateVersion over IPC", async () => {
    await import("../preload/index");
    expect(exposedBridge).not.toBeNull();

    await exposedBridge!.app.checkForUpdates?.({ manual: true });
    expect(invokeMock).toHaveBeenCalledWith(IPC_CHANNELS.APP_CHECK_UPDATE, { manual: true });

    await exposedBridge!.app.skipUpdateVersion?.("2.4.0");
    expect(invokeMock).toHaveBeenCalledWith(IPC_CHANNELS.APP_SKIP_UPDATE_VERSION, "2.4.0");
  });
});
