import type { DesktopUser } from "../../shared/types";

export type AuthedSession = {
  profileId: string;
  user: DesktopUser;
  token?: string;
};

export type ScopedToken = {
  profileId: string;
  token: string;
};

export function tokenForProfile(
  scoped: ScopedToken | null | undefined,
  profileId: string | null | undefined,
): string | null {
  if (!scoped || !profileId) {
    return null;
  }
  return scoped.profileId === profileId ? scoped.token : null;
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

export function shouldClearLiveSession(
  activeProfileId: string | null | undefined,
  failedProfileId: string | null | undefined,
): boolean {
  if (!activeProfileId || !failedProfileId) {
    return false;
  }
  return activeProfileId === failedProfileId;
}

export function isRestorePending(
  restoredProfileId: string | null | undefined,
  activeProfileId: string | null | undefined,
): boolean {
  if (!activeProfileId) {
    return false;
  }
  return restoredProfileId !== activeProfileId;
}

export function shouldDiscardStoredToken(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  return (error as { status?: unknown }).status === 401;
}
