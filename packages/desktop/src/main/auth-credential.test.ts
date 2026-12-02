import { describe, expect, it, vi } from "vitest";
import {
  captureAuthCredential,
  isAuthCredentialRequest,
  resolveAuthRoute,
  type AuthCredentialStore,
} from "./auth-credential";

function createStore(): AuthCredentialStore & {
  setToken: ReturnType<typeof vi.fn>;
  setCredentials: ReturnType<typeof vi.fn>;
} {
  return {
    setToken: vi.fn().mockResolvedValue(undefined),
    setCredentials: vi.fn().mockResolvedValue(undefined),
  } as never;
}

describe("auth-credential boundary", () => {
  it("classifies auth routes across query strings, casing, trailing slashes, and sub-path deployments", () => {
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test",
        targetUrl: "https://chat.example.test/api/auth/login",
      }),
    ).toBe(true);
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test/sub",
        targetUrl: "https://chat.example.test/sub/api/auth/login?next=%2Fsessions",
      }),
    ).toBe(true);
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test",
        targetUrl: "https://chat.example.test/API/Auth/Register/",
      }),
    ).toBe(true);
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test",
        targetUrl: "https://chat.example.test/api/auth/refresh",
      }),
    ).toBe(true);
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test/sub",
        targetUrl: "https://chat.example.test/sub/API/Auth/Refresh/?retry=1",
      }),
    ).toBe(true);
    expect(
      resolveAuthRoute({
        endpoint: "https://chat.example.test/sub",
        targetUrl: "https://chat.example.test/sub/api/auth/logout",
      }),
    ).toBe("logout");
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test/sub",
        targetUrl: "https://chat.example.test/sub/api/auth/logout",
      }),
    ).toBe(false);
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test/sub",
        targetUrl: "https://chat.example.test/sub/api/AUTH/login/",
      }),
    ).toBe(true);
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test",
        targetUrl: "https://chat.example.test/%61pi/auth/login",
      }),
    ).toBe(true);
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test/sub",
        targetUrl: "https://chat.example.test/sub/%61pi/Auth/Login/",
      }),
    ).toBe(true);
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test",
        targetUrl: "https://chat.example.test/api/auth/me",
      }),
    ).toBe(false);
    expect(
      isAuthCredentialRequest({
        endpoint: "https://chat.example.test",
        targetUrl: "https://chat.example.test/api/auth/login-history",
      }),
    ).toBe(false);
  });

  it("stores both token and refreshToken in the main process and strips both from renderer data", async () => {
    const store = createStore();
    const outcome = await captureAuthCredential({
      profileId: "profile-a",
      data: {
        user: { id: 1 },
        token: "login-token",
        refreshToken: "refresh-secret",
        accessExpiresAt: "2026-12-03T00:00:00.000Z",
        refreshExpiresAt: "2027-01-01T00:00:00.000Z",
        sessionId: "sess-1",
      },
      tokenStore: store,
    });

    expect(outcome).toEqual({
      data: {
        user: { id: 1 },
        accessExpiresAt: "2026-12-03T00:00:00.000Z",
        refreshExpiresAt: "2027-01-01T00:00:00.000Z",
        sessionId: "sess-1",
        signedIn: true,
      },
      signedIn: true,
    });
    expect((outcome.data as Record<string, unknown>).token).toBeUndefined();
    expect((outcome.data as Record<string, unknown>).refreshToken).toBeUndefined();
    expect(store.setCredentials).toHaveBeenCalledWith("profile-a", {
      accessToken: "login-token",
      refreshToken: "refresh-secret",
      accessExpiresAt: "2026-12-03T00:00:00.000Z",
      refreshExpiresAt: "2027-01-01T00:00:00.000Z",
      sessionId: "sess-1",
    });
  });

  it("stores legacy login responses without refreshToken cleanly", async () => {
    const store = createStore();
    const outcome = await captureAuthCredential({
      profileId: "profile-a",
      data: { user: { id: 1 }, token: "login-token" },
      tokenStore: store,
    });

    expect(outcome).toEqual({
      data: { user: { id: 1 }, signedIn: true },
      signedIn: true,
    });
    expect(store.setCredentials).toHaveBeenCalledWith("profile-a", {
      accessToken: "login-token",
      refreshToken: null,
      accessExpiresAt: null,
      refreshExpiresAt: null,
      sessionId: null,
    });
  });

  it("reports pending registration without storing a credential", async () => {
    const store = createStore();
    const outcome = await captureAuthCredential({
      profileId: "profile-a",
      data: { user: { id: 2 }, message: "等待审批" },
      tokenStore: store,
    });

    expect(outcome).toEqual({
      data: { user: { id: 2 }, message: "等待审批", signedIn: false },
      signedIn: false,
    });
    expect(store.setCredentials).not.toHaveBeenCalled();
    expect(store.setToken).not.toHaveBeenCalled();
  });

  it("never stores or surfaces token or refreshToken without a usable profile id", async () => {
    const store = createStore();
    const outcome = await captureAuthCredential({
      profileId: "   ",
      data: { user: { id: 3 }, token: "leaked-token", refreshToken: "leaked-refresh" },
      tokenStore: store,
    });

    expect(outcome).toEqual({
      data: { user: { id: 3 }, signedIn: false },
      signedIn: false,
    });
    expect(store.setCredentials).not.toHaveBeenCalled();
    expect(store.setToken).not.toHaveBeenCalled();
  });

  it("drops non-string tokens and refreshToken and never treats them as signed in", async () => {
    const store = createStore();
    const outcome = await captureAuthCredential({
      profileId: "profile-a",
      data: { user: { id: 4 }, token: { raw: "nested" }, refreshToken: "also-stripped" },
      tokenStore: store,
    });

    expect(outcome.data).toEqual({ user: { id: 4 }, signedIn: false });
    expect(store.setCredentials).not.toHaveBeenCalled();
    expect(store.setToken).not.toHaveBeenCalled();
  });

  it("leaves non-object payloads untouched", async () => {
    const store = createStore();
    await expect(
      captureAuthCredential({ profileId: "profile-a", data: null, tokenStore: store }),
    ).resolves.toEqual({ data: null, signedIn: false });
    expect(store.setCredentials).not.toHaveBeenCalled();
    expect(store.setToken).not.toHaveBeenCalled();
  });
});
