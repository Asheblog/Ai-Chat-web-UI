import { KeyRound, Loader2, RefreshCw, Server } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ClientUpdateCheckResult, ClientUpdateInfo } from "@aichat/shared/client-update";
import type {
  AuthCredentialStatusResult,
  AuthUnauthorizedEvent,
} from "../shared/ipc-contract";
import type {
  AuthSession,
  DesktopPreferences,
  DesktopUser,
  ResolvedColorScheme,
  ServerProfile,
} from "../shared/types";
import { DesktopApiClient } from "./api/desktop-api-client";
import { AuthScreen, type AuthScreenNotice } from "./components/AuthScreen";
import { EndpointScreen, type EndpointSaveState } from "./components/EndpointScreen";
import { ServerManagerModal } from "./components/ServerManagerModal";
import { TitleBar } from "./components/TitleBar";
import { UpdatePromptModal } from "./components/UpdatePromptModal";
import { WorkspaceView } from "./components/WorkspaceView";
import { Button } from "./components/common/Primitives";
import {
  isRestorePending,
  isSessionBoundToProfile,
  shouldClearLiveSession,
  shouldDiscardStoredToken,
  type AuthedSession,
} from "./domain/auth-session-state";
import {
  DEFAULT_DESKTOP_PREFERENCES,
  loadDesktopPreferences,
  saveDesktopPreferences,
} from "./domain/preferences";
import {
  checkServerHealth,
  DEFAULT_ENDPOINT_PROTOCOL,
  extractProtocolFromInput,
  parseEndpointInput,
  resolveEndpointDraft,
  type EndpointProtocol,
} from "./domain/server-endpoint";
import {
  loadServerProfilesState,
  removeServerProfile,
  saveServerProfilesState,
  updateServerProfileBranding,
  upsertServerProfile,
} from "./domain/server-profiles";
import { applyThemeToDocument, createTheme, resolveColorScheme } from "./domain/theme";
import { resetDesktopWebSettingsIfLoaded } from "./web-settings/runtime-context";

type ProfileSelection = Awaited<ReturnType<typeof loadServerProfilesState>>;

type ScopedAuthNotice = AuthScreenNotice & {
  profileId: string;
};

function formatUnauthorizedNotice(event: AuthUnauthorizedEvent): string {
  if (event.reason === "decrypt_failed") {
    return "系统凭据存储无法解密已保存的登录信息（可能是更新版本或系统密钥变更），请重新登录。";
  }
  if (event.reason === "revoked") {
    return event.message?.trim() || "当前设备会话已被注销，请重新登录。";
  }
  if (event.reason === "expired") {
    return "登录状态已过期，请重新登录。";
  }
  return "登录状态已过期，请重新登录。";
}

function readSystemScheme(): ResolvedColorScheme {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return "light";
  }
  return window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export function App() {
  const titlebarRef = useRef<HTMLElement>(null);
  const [preferences, setPreferences] = useState<DesktopPreferences>(DEFAULT_DESKTOP_PREFERENCES);
  const preferencesRef = useRef<DesktopPreferences>(DEFAULT_DESKTOP_PREFERENCES);
  const [systemScheme, setSystemScheme] = useState<ResolvedColorScheme>(() => readSystemScheme());
  const [platform, setPlatform] = useState<string>("win32");
  const [desktopVersion, setDesktopVersion] = useState<string>("1.0.0");
  const [availableUpdate, setAvailableUpdate] = useState<ClientUpdateInfo | null>(null);
  const [updateResult, setUpdateResult] = useState<ClientUpdateCheckResult | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = useState(false);
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const updateCheckInFlight = useRef(false);

  const [profiles, setProfiles] = useState<ServerProfile[]>([]);
  const profilesRef = useRef<ServerProfile[]>([]);
  const [activeProfileId, setActiveProfileIdState] = useState<string | null>(null);
  const activeProfileIdRef = useRef<string | null>(null);
  const profileWrites = useRef(Promise.resolve());
  const latestBrandingRequest = useRef(0);

  const [isEditingEndpoint, setIsEditingEndpoint] = useState(true);
  const [isLoadingStored, setIsLoadingStored] = useState(true);

  const [endpointProtocol, setEndpointProtocol] = useState<EndpointProtocol>(
    DEFAULT_ENDPOINT_PROTOCOL,
  );
  const [endpointInput, setEndpointInput] = useState("");
  const [saveState, setSaveState] = useState<EndpointSaveState>("idle");
  const pendingEndpointSave = useRef<{ committing: boolean } | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const [session, setSession] = useState<AuthedSession | null>(null);
  const sessionRef = useRef<AuthedSession | null>(null);
  const apiClientRef = useRef<DesktopApiClient | null>(null);
  const authEpochRef = useRef(0);
  const [restoredProfileId, setRestoredProfileId] = useState<string | null>(null);
  const [restoreError, setRestoreError] = useState<string | null>(null);
  const [restoreNonce, setRestoreNonce] = useState(0);
  const [authNotice, setAuthNotice] = useState<ScopedAuthNotice | null>(null);

  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [serverManagerOpen, setServerManagerOpen] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 768 : true,
  );
  const [settingsOpen, setSettingsOpen] = useState(false);

  useLayoutEffect(() => {
    titlebarRef.current?.toggleAttribute(
      "inert",
      settingsOpen || serverManagerOpen || updateModalOpen,
    );
  }, [settingsOpen, serverManagerOpen, updateModalOpen]);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) ?? null,
    [activeProfileId, profiles],
  );
  const activeEndpoint = activeProfile?.endpoint ?? null;
  const activeAllowInsecure = activeProfile?.allowInsecure;

  const resolvedScheme = useMemo(
    () => resolveColorScheme(preferences.themeMode, systemScheme),
    [preferences.themeMode, systemScheme],
  );
  const theme = useMemo(
    () =>
      createTheme(
        resolvedScheme,
        preferences.syncServerBrand ? activeProfile?.brandTheme : null,
      ),
    [activeProfile?.brandTheme, preferences.syncServerBrand, resolvedScheme],
  );

  useEffect(() => {
    applyThemeToDocument(theme);
    void window.aichatDesktop?.window?.setTheme?.({
      mode: preferences.themeMode,
      scheme: resolvedScheme,
    });
  }, [preferences.themeMode, resolvedScheme, theme]);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = (event: MediaQueryListEvent) => {
      setSystemScheme(event.matches ? "dark" : "light");
    };
    media.addEventListener?.("change", listener);
    return () => media.removeEventListener?.("change", listener);
  }, []);

  const replaceEndpointDraft = useCallback(() => {
    if (pendingEndpointSave.current?.committing) return false;
    pendingEndpointSave.current = null;
    setSaveState("idle");
    setErrorMessage(null);
    setSuccessMessage(null);
    return true;
  }, []);

  const applyEndpointDraft = useCallback(
    (rawEndpoint: string, fallbackProtocol: EndpointProtocol = DEFAULT_ENDPOINT_PROTOCOL) => {
      const parsed = parseEndpointInput(rawEndpoint, fallbackProtocol);
      setEndpointProtocol(parsed.protocol);
      setEndpointInput(parsed.hostInput);
    },
    [],
  );

  const setActiveProfileId = useCallback((profileId: string | null) => {
    activeProfileIdRef.current = profileId;
    setActiveProfileIdState(profileId);
  }, []);

  const applySession = useCallback((next: AuthedSession | null) => {
    sessionRef.current = next;
    authEpochRef.current += 1;
    const client = apiClientRef.current;
    if (client) {
      client.clearCache();
      client.setMediaScope(next ? `u${next.user.id}-e${authEpochRef.current}` : null);
    }
    setSession(next);
  }, []);

  useEffect(() => {
    const unsubscribe = window.aichatDesktop?.auth?.onUnauthorized?.((event) => {
      if (event.cleared === false) return;
      if (shouldClearLiveSession(activeProfileIdRef.current, event.profileId)) {
        resetDesktopWebSettingsIfLoaded();
        applySession(null);
        setAuthNotice({
          profileId: event.profileId,
          tone: event.reason === "decrypt_failed" ? "error" : "info",
          message: formatUnauthorizedNotice(event),
        });
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, [applySession]);

  const apiClient = useMemo(() => {
    if (!activeEndpoint || !activeProfileId) return null;
    const currentSession = sessionRef.current;
    const initialScope =
      currentSession && currentSession.profileId === activeProfileId
        ? `u${currentSession.user.id}-e${authEpochRef.current}`
        : undefined;
    return new DesktopApiClient({
      profileId: activeProfileId,
      endpoint: activeEndpoint,
      allowInsecure: activeAllowInsecure,
      mediaScope: initialScope,
    });
  }, [activeAllowInsecure, activeEndpoint, activeProfileId]);
  apiClientRef.current = apiClient;

  const saveProfiles = useCallback(
    (update: (current: ProfileSelection) => ProfileSelection | null) => {
      const write = profileWrites.current.then(async () => {
        const next = update({
          profiles: profilesRef.current,
          activeProfileId: activeProfileIdRef.current,
        });
        if (!next) return null;
        await saveServerProfilesState(next.profiles, next.activeProfileId);
        profilesRef.current = next.profiles;
        setProfiles(next.profiles);
        if (next.activeProfileId !== activeProfileIdRef.current) {
          resetDesktopWebSettingsIfLoaded();
          applySession(null);
          setRestoreError(null);
          setAuthNotice(null);
          setSettingsOpen(false);
          setActiveProfileId(next.activeProfileId);
        }
        return next;
      });
      profileWrites.current = write.then(
        () => undefined,
        () => undefined,
      );
      return write;
    },
    [applySession, setActiveProfileId],
  );

  const refreshProfileBranding = useCallback(
    async (
      client: DesktopApiClient,
      profileId: string,
      isCancelled: () => boolean,
      markConnected = false,
    ) => {
      const request = ++latestBrandingRequest.current;
      try {
        const branding = await client.getBranding();
        await saveProfiles((current) => {
          if (
            isCancelled() ||
            current.activeProfileId !== profileId ||
            request !== latestBrandingRequest.current
          ) {
            return null;
          }
          const updated = updateServerProfileBranding(
            current.profiles,
            profileId,
            branding,
            markConnected,
          );
          return updated === current.profiles ? null : { ...current, profiles: updated };
        });
      } catch {
        // Keep cached branding if refresh fails
      }
    },
    [saveProfiles],
  );

  useEffect(() => {
    let mounted = true;
    async function bootstrap() {
      try {
        const [prefs, profileState, appInfo] = await Promise.all([
          loadDesktopPreferences(),
          loadServerProfilesState(),
          window.aichatDesktop?.app?.getInfo?.().catch(() => null) ?? Promise.resolve(null),
        ]);
        if (!mounted) return;

        preferencesRef.current = prefs;
        setPreferences(prefs);

        if (appInfo?.platform) setPlatform(appInfo.platform);
        if (appInfo?.version) setDesktopVersion(appInfo.version);

        if (prefs.autoCheckUpdates && window.aichatDesktop?.app?.checkForUpdates) {
          void window.aichatDesktop.app
            .checkForUpdates({ manual: false })
            .then((res) => {
              if (!mounted || !res || res.checked !== true) return;
              setUpdateResult(res.result);
              if (res.result.status === "update-available") {
                const visible = preferencesRef.current.autoCheckUpdates && res.shouldPrompt;
                setAvailableUpdate(visible ? res.result.update : null);
                if (visible) {
                  setUpdateModalOpen(true);
                }
              } else {
                setAvailableUpdate(null);
              }
            })
            .catch(() => undefined);
        }

        profilesRef.current = profileState.profiles;
        setProfiles(profileState.profiles);
        setActiveProfileId(profileState.activeProfileId);

        const active = profileState.profiles.find((p) => p.id === profileState.activeProfileId);
        if (active) {
          applyEndpointDraft(active.endpoint);
          setIsEditingEndpoint(false);
        }
      } catch {
        if (mounted) {
          setErrorMessage("读取本地配置失败，请重新输入服务端地址。");
        }
      } finally {
        if (mounted) {
          setIsLoadingStored(false);
        }
      }
    }
    void bootstrap();
    return () => {
      mounted = false;
    };
  }, [applyEndpointDraft, setActiveProfileId]);

  useEffect(() => {
    let cancelled = false;

    if (!apiClient || !activeProfileId || !activeEndpoint || isEditingEndpoint) {
      return () => {
        cancelled = true;
      };
    }

    const profileId = activeProfileId;
    const client = apiClient;

    if (!isSessionBoundToProfile(sessionRef.current, profileId)) {
      applySession(null);
    }
    setRestoreError(null);

    async function restoreSession() {
      try {
        const authBridge = window.aichatDesktop?.auth;
        const statusPromise: Promise<AuthCredentialStatusResult> =
          typeof authBridge?.getCredentialStatus === "function"
            ? authBridge.getCredentialStatus(profileId)
            : (authBridge?.hasToken?.(profileId) ?? Promise.resolve(false)).then((has) => ({
                status: has ? ("present" as const) : ("missing" as const),
              }));

        const [statusOutcome] = await Promise.allSettled([
          statusPromise,
          refreshProfileBranding(client, profileId, () => cancelled, true),
        ]);
        if (cancelled || activeProfileIdRef.current !== profileId) return;

        if (statusOutcome.status === "rejected") {
          setRestoreError("无法读取本机安全凭据存储，请重试或重新登录。");
          return;
        }

        const credStatus = statusOutcome.value;
        if (credStatus.status === "unreadable") {
          setRestoreError("无法读取本机安全凭据存储，请稍后重试或重新登录。");
          return;
        }

        if (credStatus.status === "decrypt_failed") {
          setAuthNotice({
            profileId,
            tone: "info",
            message:
              "系统凭据存储无法解密已保存的登录信息（可能是更新版本或系统密钥变更），请重新登录。",
          });
          return;
        }

        if (credStatus.status === "encryption_unavailable") {
          setAuthNotice({
            profileId,
            tone: "error",
            message:
              "当前系统的安全凭据存储不可用，无法解密已保存的登录信息。请检查系统钥匙串或凭据管理器后重新登录。",
          });
          return;
        }

        if (credStatus.status !== "present") {
          return;
        }

        if (typeof authBridge?.ensureFreshSession === "function") {
          const refreshRes = await authBridge.ensureFreshSession(profileId).catch(() => null);
          if (cancelled || activeProfileIdRef.current !== profileId) return;
          if (refreshRes?.status === "unauthorized") {
            setAuthNotice({
              profileId,
              tone: "info",
              message: formatUnauthorizedNotice({
                profileId,
                cleared: true,
                reason: refreshRes.reason,
                message: refreshRes.message,
              }),
            });
            return;
          }
        }

        const user = await client.getCurrentUser();
        if (cancelled || activeProfileIdRef.current !== profileId) return;
        setAuthNotice(null);
        applySession({ profileId, user });
      } catch (error) {
        if (cancelled) return;
        if (shouldDiscardStoredToken(error)) {
          setAuthNotice((prev) =>
            prev?.profileId === profileId
              ? prev
              : {
                  profileId,
                  tone: "info",
                  message: "登录状态已过期，请重新登录。",
                },
          );
          return;
        }
        setRestoreError("暂时无法连接服务器验证登录状态，请检查网络后重试。");
      } finally {
        if (!cancelled) {
          setRestoredProfileId(profileId);
        }
      }
    }

    void restoreSession();
    return () => {
      cancelled = true;
    };
  }, [
    activeEndpoint,
    activeProfileId,
    apiClient,
    applySession,
    isEditingEndpoint,
    refreshProfileBranding,
    restoreNonce,
  ]);

  useEffect(() => {
    if (isEditingEndpoint || !apiClient || !activeProfileId) return;
    let cancelled = false;
    const profileId = activeProfileId;
    const unsubscribe = window.aichatDesktop?.window?.onFocus?.(() => {
      void window.aichatDesktop?.auth?.ensureFreshSession?.(profileId)?.catch?.(() => undefined);
      void refreshProfileBranding(apiClient, profileId, () => cancelled);
    });
    return () => {
      cancelled = true;
      unsubscribe?.();
    };
  }, [activeProfileId, apiClient, isEditingEndpoint, refreshProfileBranding]);

  const handleUpdatePreferences = useCallback((patch: Partial<DesktopPreferences>) => {
    const next = { ...preferencesRef.current, ...patch };
    preferencesRef.current = next;
    setPreferences(next);
    void saveDesktopPreferences(next).catch(() => undefined);
  }, []);

  const handleCheckForUpdates = useCallback(async () => {
    if (updateCheckInFlight.current) return;
    const bridge = window.aichatDesktop?.app?.checkForUpdates;
    if (!bridge) {
      setUpdateResult({
        status: "error",
        checkedAt: new Date().toISOString(),
        currentVersion: desktopVersion,
        code: "network",
        message: "当前桌面环境不支持在线更新检测。",
        releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/latest",
      });
      setUpdateModalOpen(true);
      return;
    }
    updateCheckInFlight.current = true;
    setIsCheckingUpdate(true);
    setUpdateModalOpen(true);
    try {
      const response = await bridge({ manual: true });
      if (response && response.checked === true) {
        setUpdateResult(response.result);
        if (response.result.status === "update-available") {
          setAvailableUpdate(response.result.update);
        } else {
          setAvailableUpdate(null);
        }
      } else if (response && response.checked === false && response.lastResult) {
        setUpdateResult(response.lastResult);
        if (response.lastResult.status === "update-available") {
          setAvailableUpdate(response.lastResult.update);
        } else {
          setAvailableUpdate(null);
        }
      } else {
        setUpdateResult({
          status: "error",
          checkedAt: new Date().toISOString(),
          currentVersion: desktopVersion,
          code: "network",
          message:
            response?.checked === false && response.skippedReason === "unsupported-platform"
              ? "当前平台暂不支持在线更新检测。"
              : "未获取到更新检查结果，请稍后重试。",
          releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/latest",
        });
      }
    } catch (error) {
      setUpdateResult({
        status: "error",
        checkedAt: new Date().toISOString(),
        currentVersion: desktopVersion,
        code: "network",
        message: error instanceof Error ? error.message : "检查更新失败，请稍后重试。",
        releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/latest",
      });
    } finally {
      updateCheckInFlight.current = false;
      setIsCheckingUpdate(false);
    }
  }, [desktopVersion]);

  const handleSkipUpdateVersion = useCallback((version: string) => {
    setAvailableUpdate((prev) => (prev?.latestVersion === version ? null : prev));
    void window.aichatDesktop?.app?.skipUpdateVersion?.(version).catch(() => undefined);
  }, []);

  useEffect(() => {
    const unsubscribe = window.aichatDesktop?.window?.onCommand?.((command) => {
      if (command === "check-updates") {
        void handleCheckForUpdates();
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, [handleCheckForUpdates]);

  // 设置页里的改名 / 头像 / 个人提示词保存后回写当前会话，标题栏与气泡立刻一致。
  const handleUserUpdated = useCallback((updatedUser: DesktopUser) => {
    const current = sessionRef.current;
    if (!current || current.user.id !== updatedUser.id) return;
    const next: AuthedSession = { ...current, user: updatedUser };
    sessionRef.current = next;
    setSession(next);
  }, []);

  // 品牌名 / 品牌色保存后失效缓存并重新拉取，侧栏与标题栏同步新品牌。
  const handleBrandingChanged = useCallback(() => {
    const client = apiClientRef.current;
    const profileId = activeProfileIdRef.current;
    if (!client || !profileId) return;
    client.invalidateBrandingCache();
    void refreshProfileBranding(client, profileId, () => activeProfileIdRef.current !== profileId);
  }, [refreshProfileBranding]);

  const normalizedPreview = useMemo(
    () => resolveEndpointDraft(endpointProtocol, endpointInput),
    [endpointInput, endpointProtocol],
  );
  const canSubmit = saveState !== "checking" && saveState !== "saving" && normalizedPreview.ok;

  const handleSaveEndpoint = useCallback(async () => {
    if (pendingEndpointSave.current) return;
    setErrorMessage(null);
    setSuccessMessage(null);

    const validation = resolveEndpointDraft(endpointProtocol, endpointInput);
    if (!validation.ok) {
      setErrorMessage(validation.message);
      return;
    }

    const request = { committing: false };
    pendingEndpointSave.current = request;
    setSaveState("checking");
    const health = await checkServerHealth(validation.endpoint);
    if (pendingEndpointSave.current !== request) return;
    if (!health.ok) {
      pendingEndpointSave.current = null;
      setSaveState("idle");
      setErrorMessage(health.message);
      return;
    }

    try {
      const tempClient = new DesktopApiClient({
        profileId: "__probe__",
        endpoint: health.endpoint,
        allowInsecure: health.allowInsecure,
      });
      const branding =
        health.branding !== undefined
          ? health.branding
          : await tempClient.getBranding().catch(() => null);
      if (pendingEndpointSave.current !== request) return;
      const saved = await saveProfiles((current) => {
        if (pendingEndpointSave.current !== request) return null;
        request.committing = true;
        setSaveState("saving");
        const { profiles: nextProfiles, profile } = upsertServerProfile(current.profiles, {
          endpoint: health.endpoint,
          branding,
          allowInsecure: health.allowInsecure,
        });
        return { profiles: nextProfiles, activeProfileId: profile.id };
      });
      if (!saved) return;

      applyEndpointDraft(health.endpoint);
      setIsEditingEndpoint(false);
      setSaveState("saved");
      setSuccessMessage("连接检测通过，服务端配置已保存。");
    } catch {
      if (pendingEndpointSave.current === request) {
        setSaveState("idle");
        setErrorMessage("服务端可达，但保存到本地失败，请重试。");
      }
    } finally {
      if (pendingEndpointSave.current === request) {
        pendingEndpointSave.current = null;
      }
    }
  }, [applyEndpointDraft, endpointInput, endpointProtocol, saveProfiles]);

  const handleSelectProfile = useCallback(
    async (profile: ServerProfile) => {
      if (!replaceEndpointDraft()) return;
      try {
        const next = await saveProfiles((current) =>
          current.profiles.some((p) => p.id === profile.id)
            ? { ...current, activeProfileId: profile.id }
            : null,
        );
        if (!next) return;
      } catch {
        setErrorMessage("切换服务器失败：无法写入本地配置，请重试。");
        return;
      }

      applyEndpointDraft(profile.endpoint);
      setIsEditingEndpoint(false);
      setSettingsOpen(false);
      setErrorMessage(null);
      setSuccessMessage(null);
      apiClientRef.current?.clearCache();
      void window.aichatDesktop?.auth?.clearSessionCache?.()?.catch?.(() => undefined);
    },
    [applyEndpointDraft, replaceEndpointDraft, saveProfiles],
  );

  const handleRemoveProfile = useCallback(
    async (profileId: string) => {
      if (!replaceEndpointDraft()) return;
      try {
        const next = await saveProfiles((current) =>
          removeServerProfile(current.profiles, profileId, current.activeProfileId),
        );
        const nextActive = next?.profiles.find((p) => p.id === next.activeProfileId);
        if (!nextActive) {
          setIsEditingEndpoint(true);
          setEndpointProtocol(DEFAULT_ENDPOINT_PROTOCOL);
          setEndpointInput("");
        }
        setErrorMessage(null);
        setSuccessMessage(null);
        apiClientRef.current?.clearCache();
        await window.aichatDesktop?.auth?.clearToken?.(profileId).catch(() => undefined);
        await window.aichatDesktop?.auth?.clearSessionCache?.()?.catch?.(() => undefined);
      } catch {
        setErrorMessage("无法移除服务器：写入本地配置失败，请重试。");
      }
    },
    [replaceEndpointDraft, saveProfiles],
  );

  const handleAuthenticated = useCallback(
    async (authSession: AuthSession) => {
      if (!activeProfileId) return;
      const profileId = activeProfileId;
      if (activeProfileIdRef.current !== profileId) return;

      // 凭据只保存在主进程 safeStorage；渲染进程仅持有用户信息。
      void window.aichatDesktop?.auth?.clearSessionCache?.()?.catch?.(() => undefined);
      applySession({ profileId, user: authSession.user });
      setRestoredProfileId(profileId);
      setRestoreError(null);
      setAuthNotice(null);
      setSettingsOpen(false);
      setErrorMessage(null);
      setSuccessMessage(null);
    },
    [activeProfileId, applySession],
  );

  const handleLogout = useCallback(async () => {
    const profileId = activeProfileIdRef.current;
    setIsLoggingOut(true);
    try {
      if (apiClient) {
        await apiClient.logout();
      }
    } catch {
      // clear local token first
    } finally {
      apiClient?.clearCache();
      if (profileId) {
        await window.aichatDesktop?.auth?.clearToken?.(profileId).catch(() => undefined);
      }
      await window.aichatDesktop?.auth?.clearSessionCache?.()?.catch?.(() => undefined);
      if (activeProfileIdRef.current === profileId) {
        resetDesktopWebSettingsIfLoaded();
        applySession(null);
        setRestoreError(null);
        setAuthNotice(null);
        setSettingsOpen(false);
      }
      setIsLoggingOut(false);
    }
  }, [apiClient, applySession]);

  const sessionBound = isSessionBoundToProfile(session, activeProfileId);
  const restorePending =
    !isEditingEndpoint &&
    Boolean(activeProfile && apiClient) &&
    !sessionBound &&
    !restoreError &&
    isRestorePending(restoredProfileId, activeProfileId);

  const inWorkspace = Boolean(
    !isLoadingStored &&
      !restorePending &&
      !isEditingEndpoint &&
      activeProfile &&
      apiClient &&
      sessionBound &&
      session,
  );

  const content = (() => {
    if (isLoadingStored) {
      return <LoadingView message="正在初始化 AIChat Desktop…" />;
    }

    if (restorePending) {
      return <LoadingView message="正在验证服务端与登录状态…" />;
    }

    if (inWorkspace && activeProfile && apiClient && session) {
      return (
        <WorkspaceView
          activeServer={activeProfile}
          apiClient={apiClient}
          availableUpdate={availableUpdate}
          desktopVersion={desktopVersion}
          isCheckingUpdate={isCheckingUpdate}
          isLoggingOut={isLoggingOut}
          onBrandingChanged={handleBrandingChanged}
          onCheckForUpdates={() => void handleCheckForUpdates()}
          onLogout={() => void handleLogout()}
          onOpenServers={() => setServerManagerOpen(true)}
          onOpenUpdateModal={() => setUpdateModalOpen(true)}
          onSetSettingsOpen={setSettingsOpen}
          onSetSidebarOpen={setSidebarOpen}
          onUpdatePreferences={handleUpdatePreferences}
          onUserUpdated={handleUserUpdated}
          preferences={preferences}
          serverManagerOpen={serverManagerOpen}
          settingsOpen={settingsOpen}
          sidebarOpen={sidebarOpen}
          updateModalOpen={updateModalOpen}
          user={session.user}
        />
      );
    }

    if (!isEditingEndpoint && activeProfile && apiClient) {
      if (restoreError) {
        return (
          <RestoreFailureView
            message={restoreError}
            onEditServer={() => {
              applyEndpointDraft(activeProfile.endpoint);
              setIsEditingEndpoint(true);
              setRestoreError(null);
            }}
            onRelogin={() => {
              const profileId = activeProfileIdRef.current;
              if (profileId) {
                void window.aichatDesktop?.auth?.clearToken?.(profileId).catch(() => undefined);
              }
              void window.aichatDesktop?.auth?.clearSessionCache?.()?.catch?.(() => undefined);
              resetDesktopWebSettingsIfLoaded();
              applySession(null);
              setRestoreError(null);
              setAuthNotice(null);
              setRestoredProfileId(profileId);
            }}
            onRetry={() => {
              setRestoreError(null);
              setAuthNotice(null);
              setRestoredProfileId(null);
              setRestoreNonce((value) => value + 1);
            }}
          />
        );
      }

      return (
        <AuthScreen
          apiClient={apiClient}
          brandName={activeProfile.brandText ?? null}
          endpoint={activeProfile.endpoint}
          key={activeProfile.id}
          onAuthenticated={handleAuthenticated}
          onDismissSessionNotice={() => setAuthNotice(null)}
          onEditEndpoint={() => {
            applyEndpointDraft(activeProfile.endpoint);
            setIsEditingEndpoint(true);
            setErrorMessage(null);
            setSuccessMessage(null);
          }}
          serverName={activeProfile.name}
          sessionNotice={
            authNotice?.profileId === activeProfile.id
              ? { tone: authNotice.tone, message: authNotice.message }
              : null
          }
        />
      );
    }

    return (
      <EndpointScreen
        activeProfileId={activeProfileId}
        brandName={
          normalizedPreview.ok && normalizedPreview.endpoint === activeEndpoint
            ? activeProfile?.brandText ?? null
            : null
        }
        canSubmit={canSubmit}
        endpointInput={endpointInput}
        endpointProtocol={endpointProtocol}
        errorMessage={errorMessage}
        isLoadingStored={isLoadingStored}
        normalizedPreview={normalizedPreview}
        onCancelEdit={
          activeProfile
            ? () => {
                if (replaceEndpointDraft()) setIsEditingEndpoint(false);
              }
            : undefined
        }
        onEndpointChange={(val) => {
          if (!replaceEndpointDraft()) return;
          const extracted = extractProtocolFromInput(val);
          if (extracted) {
            setEndpointProtocol(extracted.protocol);
            setEndpointInput(extracted.hostInput);
          } else {
            setEndpointInput(val);
          }
        }}
        onProtocolChange={(nextProtocol) => {
          if (nextProtocol === endpointProtocol || !replaceEndpointDraft()) return;
          setEndpointProtocol(nextProtocol);
        }}
        onRemoveProfile={(id) => void handleRemoveProfile(id)}
        onSaveEndpoint={() => void handleSaveEndpoint()}
        onSelectProfile={(p) => void handleSelectProfile(p)}
        saveState={saveState}
        savedProfiles={profiles}
        successMessage={successMessage}
      />
    );
  })();

  return (
    <div className="app-shell">
      <TitleBar
        activeProfile={activeProfile}
        availableUpdateVersion={availableUpdate?.latestVersion ?? null}
        headerRef={titlebarRef}
        onChangeThemeMode={(mode) => handleUpdatePreferences({ themeMode: mode })}
        onOpenServers={() => setServerManagerOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenUpdateModal={() => setUpdateModalOpen(true)}
        onToggleSidebar={() => setSidebarOpen((prev) => !prev)}
        platform={platform}
        settingsActive={settingsOpen}
        showSettingsButton={inWorkspace}
        showSidebarToggle={inWorkspace}
        sidebarOpen={sidebarOpen}
        themeMode={preferences.themeMode}
      />
      <main className="app-body">{content}</main>
      <ServerManagerModal
        activeProfileId={activeProfileId}
        onAddNewServer={() => {
          if (!replaceEndpointDraft()) return;
          setSettingsOpen(false);
          setEndpointProtocol(DEFAULT_ENDPOINT_PROTOCOL);
          setEndpointInput("");
          setIsEditingEndpoint(true);
        }}
        onClose={() => setServerManagerOpen(false)}
        onRemoveProfile={(id) => void handleRemoveProfile(id)}
        onSelectProfile={(p) => void handleSelectProfile(p)}
        profiles={profiles}
        visible={serverManagerOpen}
      />
      <UpdatePromptModal
        checking={isCheckingUpdate}
        currentVersion={desktopVersion}
        onClose={() => setUpdateModalOpen(false)}
        onRetry={() => void handleCheckForUpdates()}
        onSkipVersion={handleSkipUpdateVersion}
        platform={platform}
        result={updateResult}
        visible={updateModalOpen}
      />
    </div>
  );
}

function LoadingView({ message }: { message: string }) {
  return (
    <div className="centered-page">
      <div className="centered-state">
        <Loader2 className="spin" color="var(--primary)" size={28} />
        <p className="centered-state-desc">{message}</p>
      </div>
    </div>
  );
}

function RestoreFailureView({
  message,
  onRetry,
  onEditServer,
  onRelogin,
}: {
  message: string;
  onRetry: () => void;
  onEditServer: () => void;
  onRelogin: () => void;
}) {
  return (
    <div className="centered-page">
      <div className="centered-state">
        <h2 className="centered-state-title">无法验证登录状态</h2>
        <p className="centered-state-desc">{message}</p>
        <div className="centered-state-actions">
          <Button fullWidth icon={<RefreshCw size={15} />} label="重试" onClick={onRetry} />
          <Button
            fullWidth
            icon={<Server size={15} />}
            label="更换服务器"
            onClick={onEditServer}
            variant="secondary"
          />
          <Button
            fullWidth
            icon={<KeyRound size={15} />}
            label="重新登录"
            onClick={onRelogin}
            variant="ghost"
          />
        </div>
      </div>
    </div>
  );
}
