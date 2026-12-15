import AsyncStorage from "@react-native-async-storage/async-storage";
import type { ClientUpdatePersistedState } from "@aichat/shared/client-update";

export const MOBILE_UPDATE_STATE_KEY = "aichat.mobileUpdateState.v1";

export const DEFAULT_MOBILE_UPDATE_STATE: ClientUpdatePersistedState = {
  lastCheckedAt: null,
  skippedVersion: null,
};

export function normalizeMobileUpdateState(
  raw: Partial<ClientUpdatePersistedState> | Record<string, unknown> | null | undefined,
): ClientUpdatePersistedState {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_MOBILE_UPDATE_STATE };
  }
  const record = raw as Record<string, unknown>;
  const lastCheckedAt =
    typeof record.lastCheckedAt === "string" && record.lastCheckedAt.trim()
      ? record.lastCheckedAt.trim()
      : null;
  const skippedVersion =
    typeof record.skippedVersion === "string" && record.skippedVersion.trim()
      ? record.skippedVersion.trim().replace(/^v/i, "")
      : null;
  return { lastCheckedAt, skippedVersion };
}

export async function loadMobileUpdateState(): Promise<ClientUpdatePersistedState> {
  try {
    const raw = await AsyncStorage.getItem(MOBILE_UPDATE_STATE_KEY);
    if (!raw) return { ...DEFAULT_MOBILE_UPDATE_STATE };
    return normalizeMobileUpdateState(JSON.parse(raw) as Partial<ClientUpdatePersistedState>);
  } catch {
    return { ...DEFAULT_MOBILE_UPDATE_STATE };
  }
}

export async function saveMobileUpdateState(
  state: Partial<ClientUpdatePersistedState>,
): Promise<ClientUpdatePersistedState> {
  const normalized = normalizeMobileUpdateState(state);
  await AsyncStorage.setItem(MOBILE_UPDATE_STATE_KEY, JSON.stringify(normalized));
  return normalized;
}

let updateStateWriteQueue: Promise<void> = Promise.resolve();

/**
 * 串行化更新状态的读改写，避免在途检查与跳过版本互相覆盖。
 */
export function mutateMobileUpdateState(
  mutate: (current: ClientUpdatePersistedState) => ClientUpdatePersistedState,
): Promise<ClientUpdatePersistedState> {
  const task = updateStateWriteQueue.then(async () => {
    const current = await loadMobileUpdateState();
    return saveMobileUpdateState(mutate(current));
  });
  updateStateWriteQueue = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}
