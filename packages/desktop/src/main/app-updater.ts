import {
  checkLatestClientUpdate,
  shouldAutoPromptUpdate,
  shouldRunAutoUpdateCheck,
  type ClientUpdateCheckResult,
  type ClientUpdatePlatform,
} from "@aichat/shared/client-update";
import type {
  DesktopUpdateCheckResponse,
  DesktopUpdateState,
} from "../shared/types";
import type { DesktopStore } from "./server-store";

export function mapDesktopPlatform(platform: NodeJS.Platform | string): ClientUpdatePlatform | null {
  if (platform === "win32") return "windows";
  if (platform === "darwin") return "macos";
  return null;
}

export type DesktopAppUpdaterDeps = {
  currentVersion: string;
  platform: NodeJS.Platform | string;
  arch?: string;
  store: Pick<DesktopStore, "loadPreferences" | "loadUpdateState" | "saveUpdateState">;
  fetch: typeof globalThis.fetch;
  now?: () => Date;
  cooldownMs?: number;
  timeoutMs?: number;
  apiUrl?: string;
};

export interface DesktopAppUpdater {
  checkForUpdates(options?: { manual?: boolean }): Promise<DesktopUpdateCheckResponse>;
  skipVersion(version: string | null): Promise<DesktopUpdateState>;
}

export function createDesktopAppUpdater(deps: DesktopAppUpdaterDeps): DesktopAppUpdater {
  const now = deps.now ?? (() => new Date());
  let inFlightNetworkCheck: Promise<ClientUpdateCheckResult> | null = null;
  let lastResult: ClientUpdateCheckResult | null = null;

  const runNetworkCheck = (clientPlatform: ClientUpdatePlatform): Promise<ClientUpdateCheckResult> => {
    if (inFlightNetworkCheck) return inFlightNetworkCheck;
    const task = checkLatestClientUpdate({
      currentVersion: deps.currentVersion,
      platform: clientPlatform,
      arch: deps.arch,
      fetchFn: deps.fetch,
      apiUrl: deps.apiUrl,
      timeoutMs: deps.timeoutMs,
      now,
    }).finally(() => {
      if (inFlightNetworkCheck === task) {
        inFlightNetworkCheck = null;
      }
    });
    inFlightNetworkCheck = task;
    return task;
  };

  const performCheck = async (manual: boolean): Promise<DesktopUpdateCheckResponse> => {
    const [preferences, updateState] = await Promise.all([
      deps.store.loadPreferences(),
      deps.store.loadUpdateState(),
    ]);
    const clientPlatform = mapDesktopPlatform(deps.platform);

    if (clientPlatform === null) {
      return {
        checked: false,
        skippedReason: "unsupported-platform",
        skippedVersion: updateState.skippedVersion,
        lastCheckedAt: updateState.lastCheckedAt,
        lastResult,
      };
    }

    if (!manual) {
      if (!preferences.autoCheckUpdates) {
        return {
          checked: false,
          skippedReason: "disabled",
          skippedVersion: updateState.skippedVersion,
          lastCheckedAt: updateState.lastCheckedAt,
          lastResult,
        };
      }
      if (
        !shouldRunAutoUpdateCheck({
          enabled: true,
          lastCheckedAt: updateState.lastCheckedAt,
          now: now(),
          cooldownMs: deps.cooldownMs,
        })
      ) {
        return {
          checked: false,
          skippedReason: "cooldown",
          skippedVersion: updateState.skippedVersion,
          lastCheckedAt: updateState.lastCheckedAt,
          lastResult,
        };
      }
    }

    const result = await runNetworkCheck(clientPlatform);
    lastResult = result;

    let skippedVersion = updateState.skippedVersion;
    if (result.status !== "error") {
      const saved = await deps.store
        .saveUpdateState({
          lastCheckedAt: result.checkedAt,
          skippedVersion,
        })
        .catch(() => null);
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
  };

  return {
    checkForUpdates(options) {
      return performCheck(options?.manual === true);
    },

    async skipVersion(version) {
      const current = await deps.store.loadUpdateState();
      const normalized =
        typeof version === "string" && version.trim()
          ? version.trim().replace(/^v/i, "")
          : null;
      return deps.store.saveUpdateState({
        lastCheckedAt: current.lastCheckedAt,
        skippedVersion: normalized,
      });
    },
  };
}
