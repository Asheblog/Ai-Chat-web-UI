import Constants from "expo-constants";
import { Linking, Platform } from "react-native";
import {
  checkLatestClientUpdate,
  isTrustedReleaseUrl,
  shouldAutoPromptUpdate,
  shouldRunAutoUpdateCheck,
  type ClientUpdateCheckResult,
  type ClientUpdatePlatform,
} from "@aichat/shared/client-update";

import {
  loadMobileUpdateState,
  mutateMobileUpdateState,
} from "../storage/update-state-storage";

export type MobileUpdateCheckResponse =
  | {
      checked: true;
      result: ClientUpdateCheckResult;
      skippedVersion: string | null;
      shouldPrompt: boolean;
    }
  | {
      checked: false;
      skippedReason: "disabled" | "cooldown" | "unsupported-platform";
      skippedVersion: string | null;
      lastCheckedAt: string | null;
      lastResult: ClientUpdateCheckResult | null;
    };

export type CheckMobileClientUpdateOptions = {
  manual?: boolean;
  autoCheckEnabled?: boolean;
  currentVersion?: string;
  platform?: string;
  fetchFn?: typeof fetch;
  now?: () => Date;
  cooldownMs?: number;
  timeoutMs?: number;
  apiUrl?: string;
};

export function getCurrentMobileVersion(): string {
  const version = Constants.expoConfig?.version;
  return typeof version === "string" && version.trim() ? version.trim() : "1.0.0";
}

export function mapMobilePlatform(os: string): ClientUpdatePlatform | null {
  if (os === "android") return "android";
  if (os === "ios") return "ios";
  return null;
}

const inFlightNetworkChecks = new Map<string, Promise<ClientUpdateCheckResult>>();
let lastResult: ClientUpdateCheckResult | null = null;

function runNetworkCheck(
  mappedPlatform: ClientUpdatePlatform,
  options: CheckMobileClientUpdateOptions,
  now: () => Date,
  currentVersion: string,
): Promise<ClientUpdateCheckResult> {
  const checkKey = `${mappedPlatform}\u0000${currentVersion}\u0000${options.apiUrl ?? ""}\u0000${options.timeoutMs ?? ""}`;
  const existing = inFlightNetworkChecks.get(checkKey);
  if (existing) return existing;
  const task = checkLatestClientUpdate({
    currentVersion,
    platform: mappedPlatform,
    fetchFn: options.fetchFn,
    apiUrl: options.apiUrl,
    timeoutMs: options.timeoutMs,
    now,
  }).finally(() => {
    if (inFlightNetworkChecks.get(checkKey) === task) {
      inFlightNetworkChecks.delete(checkKey);
    }
  });
  inFlightNetworkChecks.set(checkKey, task);
  return task;
}

export async function checkMobileClientUpdate(
  options: CheckMobileClientUpdateOptions = {},
): Promise<MobileUpdateCheckResponse> {
  const manual = options.manual === true;
  const now = options.now ?? (() => new Date());
  const platformOs = options.platform ?? Platform.OS;
  const mappedPlatform = mapMobilePlatform(platformOs);
  const currentVersion = options.currentVersion ?? getCurrentMobileVersion();
  const state = await loadMobileUpdateState();

  if (mappedPlatform === null) {
    return {
      checked: false,
      skippedReason: "unsupported-platform",
      skippedVersion: state.skippedVersion,
      lastCheckedAt: state.lastCheckedAt,
      lastResult,
    };
  }

  if (!manual) {
    // Automatic checks target Android client (the only shipped mobile APK target in ADR-0055);
    // iOS unsigned side-load builds do not run store updates automatically.
    if (platformOs !== "android") {
      return {
        checked: false,
        skippedReason: "unsupported-platform",
        skippedVersion: state.skippedVersion,
        lastCheckedAt: state.lastCheckedAt,
        lastResult,
      };
    }
    if (options.autoCheckEnabled === false) {
      return {
        checked: false,
        skippedReason: "disabled",
        skippedVersion: state.skippedVersion,
        lastCheckedAt: state.lastCheckedAt,
        lastResult,
      };
    }
    if (
      !shouldRunAutoUpdateCheck({
        enabled: true,
        lastCheckedAt: state.lastCheckedAt,
        now: now(),
        cooldownMs: options.cooldownMs,
      })
    ) {
      return {
        checked: false,
        skippedReason: "cooldown",
        skippedVersion: state.skippedVersion,
        lastCheckedAt: state.lastCheckedAt,
        lastResult,
      };
    }
  }

  const result = await runNetworkCheck(mappedPlatform, options, now, currentVersion);
  lastResult = result;

  let skippedVersion = state.skippedVersion;
  if (result.status !== "error") {
    const saved = await mutateMobileUpdateState((current) => ({
      lastCheckedAt: result.checkedAt,
      skippedVersion: current.skippedVersion,
    })).catch(() => null);
    if (saved) {
      skippedVersion = saved.skippedVersion;
    }
  }

  return {
    checked: true,
    result,
    skippedVersion,
    shouldPrompt: shouldAutoPromptUpdate({ result, skippedVersion }),
  };
}

export async function skipMobileUpdateVersion(
  version: string | null,
): Promise<{ lastCheckedAt: string | null; skippedVersion: string | null }> {
  const normalized =
    typeof version === "string" && version.trim()
      ? version.trim().replace(/^v/i, "")
      : null;
  return mutateMobileUpdateState((current) => ({
    lastCheckedAt: current.lastCheckedAt,
    skippedVersion: normalized,
  }));
}

export async function openMobileUpdateUrl(url: string | null | undefined): Promise<boolean> {
  if (!isTrustedReleaseUrl(url)) return false;
  try {
    await Linking.openURL(url.trim());
    return true;
  } catch {
    return false;
  }
}

/** 仅测试使用：重置单飞缓存。 */
export function resetMobileUpdateCacheForTest(): void {
  inFlightNetworkChecks.clear();
  lastResult = null;
}
