import type { MobileUser, StoredAuthCredentials } from "../auth-types";

/**
 * 登录会话必须与产生它的服务器绑定：token 与用户身份只对同一 profile 有效。
 * 切换服务器时若两者不同步，工作区会带着旧服务器的 token 去请求新服务器。
 */
export type AuthedSession = {
  profileId: string;
  token: string;
  user: MobileUser;
  refreshToken?: string | null;
  accessExpiresAt?: string | null;
  refreshExpiresAt?: string | null;
  sessionId?: string | null;
};

/**
 * 进程内暂存的 token 必须记录它属于哪台服务器。
 * 只存字符串时，切站前的旧客户端（闭包里的旧 profileId）会读到新服务器的 token。
 */
export type ScopedToken = {
  profileId: string;
  token: string;
};

export type ScopedCredentials = {
  profileId: string;
  credentials: StoredAuthCredentials;
};

/** 只把 token 交给产生它的服务器；profileId 不匹配一律返回 null。 */
export function tokenForProfile(
  scoped: ScopedToken | null | undefined,
  profileId: string | null | undefined,
): string | null {
  if (!scoped || !profileId) {
    return null;
  }
  return scoped.profileId === profileId ? scoped.token : null;
}

/** 只把双 token 凭证交给产生它的服务器；profileId 不匹配一律返回 null。 */
export function credentialsForProfile(
  scoped: ScopedCredentials | null | undefined,
  profileId: string | null | undefined,
): StoredAuthCredentials | null {
  if (!scoped || !profileId) {
    return null;
  }
  return scoped.profileId === profileId ? scoped.credentials : null;
}

export function isSessionBoundToProfile(
  session: AuthedSession | null | undefined,
  profileId: string | null | undefined,
): boolean {
  if (!session || !profileId) {
    return false;
  }
  return session.profileId === profileId;
}

/**
 * 只有当前服务器自己的 401 才能清空界面会话；
 * 旧服务器迟到的 401 只失效它自己的凭证，不得把刚切过去的服务器顶下线。
 */
export function shouldClearLiveSession(
  activeProfileId: string | null | undefined,
  failedProfileId: string | null | undefined,
): boolean {
  if (!activeProfileId || !failedProfileId) {
    return false;
  }
  return activeProfileId === failedProfileId;
}

/**
 * 判断失效的 access/refresh 凭证是否仍与当前在线凭证一致。
 * 只要已经通过刷新或重登换成了新凭证，旧 401 不得把在线会话踢下线。
 */
export function isMatchingLiveCredentials(
  live: StoredAuthCredentials | null | undefined,
  failedToken: string,
  failedRefreshToken?: string | null,
): boolean {
  if (!live || live.accessToken !== failedToken) {
    return false;
  }
  if (
    failedRefreshToken !== undefined &&
    failedRefreshToken !== null &&
    (live.refreshToken ?? null) !== failedRefreshToken
  ) {
    return false;
  }
  return true;
}

/**
 * 刷新回包是否仍属于发起它的那份凭据：
 * access / refresh / session 任一不同，就说明同档案已重新登录（换号）或已登出，
 * 旧回包只能丢弃，绝不能拿新凭据当 CAS 基准把旧 token 写回槽位。
 */
export function isSameCredentialSource(
  current: StoredAuthCredentials | null | undefined,
  expected: StoredAuthCredentials | null | undefined,
): boolean {
  if (!current || !expected) {
    return false;
  }
  if (current.accessToken !== expected.accessToken) {
    return false;
  }
  if ((current.refreshToken ?? null) !== (expected.refreshToken ?? null)) {
    return false;
  }
  return (current.sessionId ?? null) === (expected.sessionId ?? null);
}

/** 活动服务器的会话恢复是否尚未跑完（决定显示“恢复中”还是登录页）。 */
export function isRestorePending(
  restoredProfileId: string | null | undefined,
  activeProfileId: string | null | undefined,
): boolean {
  if (!activeProfileId) {
    return false;
  }
  return restoredProfileId !== activeProfileId;
}

/**
 * 已保存的 token 只在服务端明确判定失效（UnauthorizedApiError / 401）时丢弃。
 * 网络错误、超时、代理非 JSON 401、密码错误 401（MobileApiError）及 5xx 都保留凭证，
 * 否则离线或瞬态故障会永久清掉登录状态。
 */
export function shouldDiscardStoredToken(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const maybeError = error as { name?: unknown; status?: unknown };
  if (maybeError.name === "UnauthorizedApiError") {
    return true;
  }
  if (maybeError.name === "MobileApiError") {
    return false;
  }
  return maybeError.status === 401;
}
