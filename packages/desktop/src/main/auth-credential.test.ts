import { describe, expect, it, vi } from "vitest";
import {
  captureAuthCredential,
  isAuthCredentialRequest,
  type AuthCredentialStore,
} from "./auth-credential";

function createStore(): AuthCredentialStore & { setToken: ReturnType<typeof vi.fn> } {
  return { setToken: vi.fn().mockResolvedValue(undefined) } as never;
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

  it("stores the login token in the main process and returns only user + signedIn", async () => {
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
    expect(store.setToken).toHaveBeenCalledWith("profile-a", "login-token");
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
    expect(store.setToken).not.toHaveBeenCalled();
  });

  it("never stores or surfaces a token without a usable profile id", async () => {
    const store = createStore();
    const outcome = await captureAuthCredential({
      profileId: "   ",
      data: { user: { id: 3 }, token: "leaked-token" },
      tokenStore: store,
    });

    expect(outcome).toEqual({
      data: { user: { id: 3 }, signedIn: false },
      signedIn: false,
    });
    expect(store.setToken).not.toHaveBeenCalled();
  });

  it("drops a non-string token and never treats it as signed in", async () => {
    const store = createStore();
    const outcome = await captureAuthCredential({
      profileId: "profile-a",
      data: { user: { id: 4 }, token: { raw: "nested" } },
      tokenStore: store,
    });

    expect(outcome.data).toEqual({ user: { id: 4 }, signedIn: false });
    expect(store.setToken).not.toHaveBeenCalled();
  });

  it("leaves non-object payloads untouched", async () => {
    const store = createStore();
    await expect(
      captureAuthCredential({ profileId: "profile-a", data: null, tokenStore: store }),
    ).resolves.toEqual({ data: null, signedIn: false });
    expect(store.setToken).not.toHaveBeenCalled();
  });
});
