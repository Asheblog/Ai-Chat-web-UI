import { BRAND_THEME_STORAGE_KEYS, type BrandThemeColors } from "@aichat/shared";
import type { DesktopBridge } from "../../shared/ipc-contract";
import type { BrandingInfo, ServerProfile } from "../../shared/types";
import { normalizeBrandName } from "./branding";
import { buildServerProfileId, normalizeServerEndpointKey } from "./server-identity";

export { buildServerProfileId };

export type ServerProfileStorageBridge = Pick<
  DesktopBridge["servers"],
  "loadState" | "saveState"
>;

function getDefaultServerBridge(): ServerProfileStorageBridge | undefined {
  return typeof window !== "undefined" ? window.aichatDesktop?.servers : undefined;
}

function normalizeBrandColor(value?: string | null): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export function deriveServerName(endpoint: string, brandText?: string | null): string {
  const normalizedBrand = normalizeBrandName(brandText);
  if (normalizedBrand) {
    return normalizedBrand;
  }
  try {
    const parsed = new URL(endpoint);
    return parsed.host || endpoint;
  } catch {
    return endpoint;
  }
}

export async function loadServerProfilesState(
  bridge: ServerProfileStorageBridge | undefined = getDefaultServerBridge(),
): Promise<{ profiles: ServerProfile[]; activeProfileId: string | null }> {
  if (!bridge) {
    return { profiles: [], activeProfileId: null };
  }
  const state = await bridge.loadState();
  const profiles = Array.isArray(state?.profiles)
    ? state.profiles.filter(
        (item): item is ServerProfile =>
          Boolean(
            item &&
              typeof item.id === "string" &&
              item.id.trim().length > 0 &&
              typeof item.endpoint === "string" &&
              item.endpoint.trim().length > 0,
          ),
      )
    : [];
  const activeProfileId =
    state?.activeProfileId && profiles.some((p) => p.id === state.activeProfileId)
      ? state.activeProfileId
      : (profiles[0]?.id ?? null);
  return { profiles, activeProfileId };
}

export async function saveServerProfilesState(
  profiles: ServerProfile[],
  activeProfileId: string | null,
  bridge: ServerProfileStorageBridge | undefined = getDefaultServerBridge(),
): Promise<void> {
  if (!bridge) return;
  await bridge.saveState(profiles, activeProfileId);
}

function pickProfileId(profiles: ServerProfile[], endpoint: string): string {
  const baseId = buildServerProfileId(endpoint);
  if (!profiles.some((p) => p.id === baseId)) {
    return baseId;
  }
  let suffix = 2;
  while (profiles.some((p) => p.id === `${baseId}_${suffix}`)) {
    suffix += 1;
  }
  return `${baseId}_${suffix}`;
}

export function upsertServerProfile(
  profiles: ServerProfile[],
  input: {
    endpoint: string;
    name?: string | null;
    branding?: BrandingInfo | null;
    allowInsecure?: boolean;
  },
): { profiles: ServerProfile[]; profile: ServerProfile } {
  const endpoint = input.endpoint.trim().replace(/\/+$/, "");
  const endpointKey = normalizeServerEndpointKey(endpoint);
  const existing = profiles.find(
    (p) => normalizeServerEndpointKey(p.endpoint) === endpointKey,
  );

  const { brandText, brandTheme } = readProfileBranding(existing, input.branding);
  const allowInsecure =
    typeof input.allowInsecure === "boolean"
      ? input.allowInsecure
      : existing?.allowInsecure;

  const profile: ServerProfile = {
    id: existing?.id ?? pickProfileId(profiles, endpoint),
    name: input.name?.trim() || deriveServerName(endpoint, brandText),
    endpoint,
    lastConnectedAt: new Date().toISOString(),
    brandText,
    brandTheme,
    ...(allowInsecure !== undefined ? { allowInsecure } : {}),
  };

  const rest = profiles.filter((p) => p.id !== profile.id);
  return {
    profiles: [profile, ...rest],
    profile,
  };
}

function readProfileBranding(profile: ServerProfile | undefined, branding?: BrandingInfo | null) {
  const brandText = normalizeBrandName(
    branding && Object.prototype.hasOwnProperty.call(branding, "brand_text")
      ? branding.brand_text
      : profile?.brandText,
  );
  if (!branding) return { brandText, brandTheme: profile?.brandTheme ?? null };

  const theme: BrandThemeColors = {};
  for (const key of BRAND_THEME_STORAGE_KEYS) theme[key] = normalizeBrandColor(branding[key]);
  const unchanged = BRAND_THEME_STORAGE_KEYS.every(
    (key) => normalizeBrandColor(profile?.brandTheme?.[key]) === theme[key],
  );
  return { brandText, brandTheme: unchanged ? profile?.brandTheme ?? null : theme };
}

export function updateServerProfileBranding(
  profiles: ServerProfile[],
  profileId: string,
  branding: BrandingInfo,
  markConnected = false,
): ServerProfile[] {
  const profile = profiles.find((item) => item.id === profileId);
  if (!profile) return profiles;

  const { brandText, brandTheme } = readProfileBranding(profile, branding);
  const nameChanged = brandText !== normalizeBrandName(profile.brandText);
  const themeChanged = brandTheme !== (profile.brandTheme ?? null);
  if (!nameChanged && !themeChanged && !markConnected) return profiles;

  const updated: ServerProfile = {
    ...profile,
    name: nameChanged ? deriveServerName(profile.endpoint, brandText) : profile.name,
    brandText,
    brandTheme,
  };
  if (markConnected) {
    return [
      { ...updated, lastConnectedAt: new Date().toISOString() },
      ...profiles.filter((item) => item.id !== profileId),
    ];
  }
  return profiles.map((item) => (item.id === profileId ? updated : item));
}

export function removeServerProfile(
  profiles: ServerProfile[],
  profileId: string,
  activeProfileId: string | null,
): { profiles: ServerProfile[]; activeProfileId: string | null } {
  const next = profiles.filter((p) => p.id !== profileId);
  const nextActive =
    activeProfileId === profileId ? (next[0]?.id ?? null) : activeProfileId;
  return { profiles: next, activeProfileId: nextActive };
}
