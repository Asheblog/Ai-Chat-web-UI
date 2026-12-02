import { describe, expect, it } from "vitest";

import { MobileApiError, UnauthorizedApiError } from "../mobile-api-client";
import type { MobileUser } from "../auth-types";
import {
  credentialsForProfile,
  isMatchingLiveCredentials,
  isSameCredentialSource,
  isRestorePending,
  isSessionBoundToProfile,
  shouldClearLiveSession,
  shouldDiscardStoredToken,
  tokenForProfile,
  type AuthedSession,
} from "./auth-session-state";

const user: MobileUser = {
  id: 1,
  username: "alice",
  role: "USER",
  status: "ACTIVE",
};
const sessionA: AuthedSession = { profileId: "server-a", token: "token-a", user };

describe("登录会话与服务器的绑定关系", () => {
  it("只有会话归属的服务器才能进入工作区", () => {
    expect(isSessionBoundToProfile(sessionA, "server-a")).toBe(true);
    expect(isSessionBoundToProfile(sessionA, "server-b")).toBe(false);
    expect(isSessionBoundToProfile(sessionA, null)).toBe(false);
    expect(isSessionBoundToProfile(null, "server-a")).toBe(false);
  });

  it("旧服务器的 401 不得清掉当前服务器的在线会话", () => {
    expect(shouldClearLiveSession("server-a", "server-a")).toBe(true);
    expect(shouldClearLiveSession("server-b", "server-a")).toBe(false);
    expect(shouldClearLiveSession(null, "server-a")).toBe(false);
    expect(shouldClearLiveSession("server-a", null)).toBe(false);
  });

  it("活动服务器尚未完成会话恢复时应显示恢复中", () => {
    expect(isRestorePending(null, "server-a")).toBe(true);
    expect(isRestorePending("server-b", "server-a")).toBe(true);
    expect(isRestorePending("server-a", "server-a")).toBe(false);
    expect(isRestorePending("server-a", null)).toBe(false);
  });

  it("仅在终端 UnauthorizedApiError / 401 时丢弃已保存凭证，业务 401 与网络故障保留凭证", () => {
    expect(shouldDiscardStoredToken(new UnauthorizedApiError())).toBe(true);
    expect(shouldDiscardStoredToken({ status: 401 })).toBe(true);
    expect(shouldDiscardStoredToken(new MobileApiError("当前密码错误", 401, "AUTH_PASSWORD_INCORRECT"))).toBe(false);
    expect(shouldDiscardStoredToken(new MobileApiError("无法连接服务端，请确认网络和服务端地址。"))).toBe(false);
    expect(shouldDiscardStoredToken(new Error("timeout"))).toBe(false);
    expect(shouldDiscardStoredToken(null)).toBe(false);
  });

  it("token 与双 token 凭证只交给所属服务器，切站后的旧客户端拿不到新凭证", () => {
    const scoped = { profileId: "server-a", token: "token-a" };
    expect(tokenForProfile(scoped, "server-a")).toBe("token-a");
    expect(tokenForProfile(scoped, "server-b")).toBeNull();
    expect(tokenForProfile(scoped, null)).toBeNull();
    expect(tokenForProfile(null, "server-a")).toBeNull();

    const scopedCreds = {
      profileId: "server-a",
      credentials: { accessToken: "at-a", refreshToken: "rt-a" },
    };
    expect(credentialsForProfile(scopedCreds, "server-a")).toEqual({
      accessToken: "at-a",
      refreshToken: "rt-a",
    });
    expect(credentialsForProfile(scopedCreds, "server-b")).toBeNull();
  });

  it("isMatchingLiveCredentials 仅在 access 与 refresh 均匹配当前在线凭证时返回 true", () => {
    const live = { accessToken: "at-1", refreshToken: "rt-1" };
    expect(isMatchingLiveCredentials(live, "at-1")).toBe(true);
    expect(isMatchingLiveCredentials(live, "at-1", "rt-1")).toBe(true);
    expect(isMatchingLiveCredentials(live, "at-1", "rt-old")).toBe(false);
    expect(isMatchingLiveCredentials(live, "at-old", "rt-1")).toBe(false);
    expect(isMatchingLiveCredentials(null, "at-1")).toBe(false);
  });

  it("isSameCredentialSource 要求 access / refresh / session 三项都仍与源凭据一致", () => {
    const source = { accessToken: "at-1", refreshToken: "rt-1", sessionId: "sess-1" };

    expect(isSameCredentialSource(source, { ...source })).toBe(true);
    expect(isSameCredentialSource(source, { ...source, accessToken: "at-2" })).toBe(false);
    expect(isSameCredentialSource(source, { ...source, refreshToken: "rt-2" })).toBe(false);
    expect(isSameCredentialSource(source, { ...source, sessionId: "sess-2" })).toBe(false);
    expect(isSameCredentialSource(null, source)).toBe(false);
    expect(isSameCredentialSource(source, null)).toBe(false);
  });

  it("服务端返回 403/500 不属于凭证失效", () => {
    expect(shouldDiscardStoredToken(new MobileApiError("请求失败，服务端返回 500。", 500))).toBe(false);
    expect(shouldDiscardStoredToken(new MobileApiError("无权限", 403))).toBe(false);
  });
});
