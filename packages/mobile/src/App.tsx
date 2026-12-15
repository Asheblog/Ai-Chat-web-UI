import { StatusBar } from "expo-status-bar";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  AppState,
  Platform,
  StyleSheet,
  Text,
  View,
  type AppStateStatus,
} from "react-native";
import { SafeAreaProvider, SafeAreaView } from "react-native-safe-area-context";

import type { AuthSession, StoredAuthCredentials } from "./auth-types";
import { ServerManagerSheet } from "./components/sheets/ServerManagerSheet";
import { UpdatePromptSheet } from "./components/sheets/UpdatePromptSheet";
import { Button } from "./components/ui/UiPrimitives";
import { MobileApiClient, type UnauthorizedInfo } from "./mobile-api-client";
import { setHapticsEnabled } from "./native/haptics";
import { AuthScreen } from "./screens/AuthScreen";
import { EndpointScreen, type EndpointSaveState } from "./screens/EndpointScreen";
import { WorkspaceScreen } from "./screens/WorkspaceScreen";
import {
  checkServerHealth,
  DEFAULT_ENDPOINT_PROTOCOL,
  extractProtocolFromInput,
  resolveEndpointDraft,
  parseEndpointInput,
  type EndpointProtocol,
} from "./server-endpoint";
import {
  credentialsForProfile,
  isMatchingLiveCredentials,
  isRestorePending,
  isSameCredentialSource,
  isSessionBoundToProfile,
  shouldClearLiveSession,
  shouldDiscardStoredToken,
  type AuthedSession,
  type ScopedCredentials,
} from "./storage/auth-session-state";
import {
  clearAuthCredentialsIfCurrent,
  clearAuthToken,
  loadAuthCredentialsResult,
  saveAuthCredentials,
  updateAuthCredentialsIfCurrent,
} from "./storage/auth-token-storage";
import {
  DEFAULT_MOBILE_PREFERENCES,
  loadMobilePreferences,
  saveMobilePreferences,
} from "./storage/preferences-storage";
import {
  updateServerProfileBranding,
  loadServerProfilesState,
  removeServerProfile,
  saveServerProfilesState,
  upsertServerProfile,
} from "./storage/server-profiles";
import { ThemeProvider, useAppTheme } from "./theme/ThemeProvider";
import { spacing } from "./theme/tokens";
import type { MobilePreferences, ServerProfile } from "./types/mobile";
import {
  checkMobileClientUpdate,
  getCurrentMobileVersion,
  skipMobileUpdateVersion,
} from "./update/client-update";
import type { ClientUpdateCheckResult, ClientUpdateInfo } from "@aichat/shared/client-update";

type ProfileSelection = Awaited<ReturnType<typeof loadServerProfilesState>>;

function buildMobileDeviceName(): string {
  const os = Platform?.OS;
  const rawVersion = Platform?.Version;
  const version =
    rawVersion !== undefined && rawVersion !== null && String(rawVersion).trim()
      ? ` (${rawVersion})`
      : "";
  if (os === "android") return `Android${version}`;
  if (os === "ios") return `iOS${version}`;
  return os ? `${os}${version}` : "AIChat Mobile";
}

function formatUnauthorizedNotice(info?: UnauthorizedInfo): string {
  switch (info?.reason) {
    case "AUTH_SESSION_REVOKED":
      return "当前设备登录会话已被撤销，请重新登录。";
    case "AUTH_ACCOUNT_DISABLED":
      return "当前账号已被禁用，请联系管理员。";
    case "AUTH_ACCOUNT_PENDING":
      return "当前账号正在等待管理员审批，暂时无法使用。";
    default:
      return "登录状态已过期，请重新登录。";
  }
}

export default function App() {
  return (
    <SafeAreaProvider>
      <ThemeProvider>
        <MobileRoot />
      </ThemeProvider>
    </SafeAreaProvider>
  );
}

function MobileRoot() {
  const { theme, setThemeMode, setSyncServerBrand, applyBranding } = useAppTheme();

  const [preferences, setPreferences] = useState<MobilePreferences>(DEFAULT_MOBILE_PREFERENCES);
  const preferencesRef = useRef<MobilePreferences>(DEFAULT_MOBILE_PREFERENCES);
  const [mobileAppVersion] = useState<string>(() => getCurrentMobileVersion());
  const [availableUpdate, setAvailableUpdate] = useState<ClientUpdateInfo | null>(null);
  const [updateResult, setUpdateResult] = useState<ClientUpdateCheckResult | null>(null);
  const [updateSheetVisible, setUpdateSheetVisible] = useState(false);
  const [isCheckingUpdate, setIsCheckingUpdate] = useState(false);
  const [updateBannerDismissed, setUpdateBannerDismissed] = useState(false);
  const [preferencesLoaded, setPreferencesLoaded] = useState(false);
  const updateCheckRequestRef = useRef(0);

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

  // 登录会话与产生它的服务器绑定；双 token 凭证与用户身份永远成套切换。
  const [session, setSession] = useState<AuthedSession | null>(null);
  const sessionRef = useRef<AuthedSession | null>(null);
  const apiClientRef = useRef<MobileApiClient | null>(null);
  const credentialsRef = useRef<ScopedCredentials | null>(null);
  const [restoredProfileId, setRestoredProfileId] = useState<string | null>(null);
  const [restoreError, setRestoreErrorState] = useState<string | null>(null);
  const restoreErrorRef = useRef<string | null>(null);
  const [restoreNonce, setRestoreNonce] = useState(0);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [persistenceWarning, setPersistenceWarning] = useState<string | null>(null);

  const [isLoggingOut, setIsLoggingOut] = useState(false);
  const [serverManagerOpen, setServerManagerOpen] = useState(false);

  const activeProfile = useMemo(
    () => profiles.find((p) => p.id === activeProfileId) ?? null,
    [activeProfileId, profiles],
  );
  const activeEndpoint = activeProfile?.endpoint ?? null;
  const activeBrandTheme = activeProfile?.brandTheme;

  useEffect(() => {
    applyBranding(activeBrandTheme);
  }, [activeBrandTheme, applyBranding]);

  const setActiveProfileId = useCallback((profileId: string | null) => {
    activeProfileIdRef.current = profileId;
    setActiveProfileIdState(profileId);
  }, []);

  const setRestoreError = useCallback((next: string | null) => {
    restoreErrorRef.current = next;
    setRestoreErrorState(next);
  }, []);

  const applySession = useCallback((next: AuthedSession | null) => {
    sessionRef.current = next;
    apiClientRef.current?.clearCache?.();
    credentialsRef.current = next
      ? {
          profileId: next.profileId,
          credentials: {
            accessToken: next.token,
            refreshToken: next.refreshToken ?? null,
            accessExpiresAt: next.accessExpiresAt ?? null,
            refreshExpiresAt: next.refreshExpiresAt ?? null,
            sessionId: next.sessionId ?? null,
          },
        }
      : null;
    setSession(next);
  }, []);

  const handleCredentialsRefreshed = useCallback(
    async (
      profileId: string,
      next: StoredAuthCredentials,
      expected: StoredAuthCredentials,
    ): Promise<boolean> => {
      const previous = credentialsForProfile(credentialsRef.current, profileId);
      // 以“发起刷新时的源凭据”为 CAS 基准：同档案已登出、切站或换号重新登录时，
      // 当前凭据不再匹配源凭据，旧回包既不能写盘也不能写回内存。
      if (!previous || !isSameCredentialSource(previous, expected)) {
        return false;
      }
      const expectedAccessToken = expected.accessToken;

      let effective: StoredAuthCredentials | null;
      try {
        effective = await updateAuthCredentialsIfCurrent(profileId, expectedAccessToken, next);
      } catch (error) {
        console.warn("[AIChat Mobile] Failed to persist refreshed credentials:", error);
        effective = next;
        if (activeProfileIdRef.current === profileId) {
          setPersistenceWarning(
            "登录凭证已刷新，但写入本机安全存储失败；应用重启后可能需要重新登录。",
          );
        }
      }

      // 槽位已被登出或新登录覆盖：不再把旧刷新结果写回内存。
      if (!effective) {
        return false;
      }

      if (activeProfileIdRef.current !== profileId) {
        return false;
      }

      // 等待落盘期间会话可能已被清空或被更新的凭证替换，只有仍匹配才写回内存。
      const currentInMemory = credentialsForProfile(credentialsRef.current, profileId);
      if (!currentInMemory || !isSameCredentialSource(currentInMemory, expected)) {
        return false;
      }

      credentialsRef.current = { profileId, credentials: effective };

      const live = sessionRef.current;
      if (live && live.profileId === profileId) {
        const updatedSession: AuthedSession = {
          ...live,
          token: effective.accessToken,
          refreshToken: effective.refreshToken ?? null,
          accessExpiresAt: effective.accessExpiresAt ?? null,
          refreshExpiresAt: effective.refreshExpiresAt ?? null,
          sessionId: effective.sessionId ?? null,
        };
        sessionRef.current = updatedSession;
        setSession(updatedSession);
      }
      return true;
    },
    [],
  );

  const handleUnauthorized = useCallback(
    async (failedProfileId: string, failedToken: string, info?: UnauthorizedInfo) => {
      const liveSession = sessionRef.current;
      const liveCreds = credentialsForProfile(credentialsRef.current, failedProfileId);
      const matchesLiveSession =
        Boolean(liveSession && liveSession.profileId === failedProfileId) &&
        isMatchingLiveCredentials(liveCreds, failedToken, info?.failedRefreshToken);
      const matchesPendingRestore =
        !liveSession &&
        isMatchingLiveCredentials(liveCreds, failedToken, info?.failedRefreshToken);

      // 只有“失败的那一份凭证仍是当前在线/恢复中的凭证”时才退回登录页：
      // 旧服务器迟到的 401 不能顶下线其它服务器，同服务器刷新/重登后的新凭证也不能被清。
      if (shouldClearLiveSession(activeProfileIdRef.current, failedProfileId)) {
        if (matchesLiveSession) {
          applySession(null);
          setPersistenceWarning(null);
          // 终态失效优先于任何「重试恢复」提示：直接落到带原因的登录页。
          setRestoreError(null);
          setAuthNotice(formatUnauthorizedNotice(info));
        } else if (matchesPendingRestore) {
          apiClientRef.current?.clearCache?.();
          credentialsRef.current = null;
          setRestoreError(null);
          setAuthNotice(formatUnauthorizedNotice(info));
        }
      }

      // 同理，只能删掉“失败的那一份”已保存凭证；槽位里若已是新凭证必须保留。
      // 读-比较-删在存储层的同一队列内完成，避免与并发登录保存交错（TOCTOU）。
      await clearAuthCredentialsIfCurrent(
        failedProfileId,
        failedToken,
        info?.failedRefreshToken,
      ).catch(() => undefined);
    },
    [applySession, setRestoreError],
  );

  // 依赖只取字符串：profiles 刷新（品牌色、最近连接时间）不能重建客户端，
  // 否则恢复流程自己触发的 profiles 更新会让恢复 effect 反复重跑。
  const apiClient = useMemo(() => {
    if (!activeEndpoint || !activeProfileId) {
      return null;
    }
    const profileId = activeProfileId;
    return new MobileApiClient({
      endpoint: activeEndpoint,
      deviceName: buildMobileDeviceName(),
      // 作用域凭证：旧客户端（切站前创建、仍有残余异步调用）拿不到新服务器的 token。
      getCredentials: () => credentialsForProfile(credentialsRef.current, profileId),
      onCredentialsRefreshed: (next, expected) =>
        handleCredentialsRefreshed(profileId, next, expected),
      onUnauthorized: (failedToken, info) => handleUnauthorized(profileId, failedToken, info),
    });
  }, [activeEndpoint, activeProfileId, handleCredentialsRefreshed, handleUnauthorized]);
  apiClientRef.current = apiClient;

  const saveProfiles = useCallback((update: (current: ProfileSelection) => ProfileSelection | null) => {
    // 在队列内用最新档案计算变更，并在写盘成功后再提交内存。
    const write = profileWrites.current.then(async () => {
      const next = update({ profiles: profilesRef.current, activeProfileId: activeProfileIdRef.current });
      if (!next) return null;
      await saveServerProfilesState(next.profiles, next.activeProfileId);
      profilesRef.current = next.profiles;
      setProfiles(next.profiles);
      if (next.activeProfileId !== activeProfileIdRef.current) {
        applySession(null);
        setRestoreError(null);
        setAuthNotice(null);
        setPersistenceWarning(null);
        setActiveProfileId(next.activeProfileId);
      }
      return next;
    });
    profileWrites.current = write.then(() => undefined, () => undefined);
    return write;
  }, [applySession, setActiveProfileId, setRestoreError]);

  const refreshProfileBranding = useCallback(async (
    client: MobileApiClient,
    profileId: string,
    isCancelled: () => boolean,
    options: { markConnected?: boolean; forceRefresh?: boolean } = {},
  ) => {
    const request = ++latestBrandingRequest.current;
    const markConnected = options.markConnected === true;
    try {
      // 回到前台必须绕过 30s 读缓存（ADR 0051：回到前台时刷新品牌）；连接/恢复沿用普通读取。
      const branding = options.forceRefresh
        ? await client.getBranding({ forceRefresh: true })
        : await client.getBranding();
      await saveProfiles((current) => {
        if (isCancelled() || current.activeProfileId !== profileId || request !== latestBrandingRequest.current) {
          return null;
        }
        const profiles = updateServerProfileBranding(current.profiles, profileId, branding, markConnected);
        return profiles === current.profiles ? null : { ...current, profiles };
      });
    } catch {
      // 保留该站点已缓存的品牌，不因刷新失败打断登录或会话。
    }
  }, [saveProfiles]);

  useEffect(() => {
    let mounted = true;
    void import("./native/media")
      .then(({ cleanupStaleMediaCacheFiles }) => cleanupStaleMediaCacheFiles())
      .catch(() => undefined);

    async function bootstrap() {
      try {
        const [prefs, profileState] = await Promise.all([
          loadMobilePreferences(),
          loadServerProfilesState(),
        ]);
        if (!mounted) return;

        preferencesRef.current = prefs;
        setPreferencesLoaded(true);
        setPreferences(prefs);
        setThemeMode(prefs.themeMode);
        setSyncServerBrand(prefs.syncServerBrand);
        setHapticsEnabled(prefs.hapticsEnabled);

        if (Platform.OS === "android") {
          void checkMobileClientUpdate({
            manual: false,
            autoCheckEnabled: prefs.autoCheckUpdates,
          })
            .then((response) => {
              if (!mounted) return;
              if (response.checked) {
                setUpdateResult(response.result);
                if (response.result.status === "update-available") {
                  const current = preferencesRef.current;
                  const visible = current.autoCheckUpdates && response.shouldPrompt;
                  setAvailableUpdate(visible ? response.result.update : null);
                  setUpdateBannerDismissed(!visible);
                  if (visible) {
                    setUpdateSheetVisible(true);
                  }
                } else {
                  setAvailableUpdate(null);
                }
              } else if (response.lastResult) {
                setUpdateResult(response.lastResult);
                if (
                  preferencesRef.current.autoCheckUpdates &&
                  response.lastResult.status === "update-available" &&
                  response.skippedVersion !== response.lastResult.update.latestVersion
                ) {
                  setAvailableUpdate(response.lastResult.update);
                }
              }
            })
            .catch(() => undefined);
        }

        profilesRef.current = profileState.profiles;
        setProfiles(profileState.profiles);
        setActiveProfileId(profileState.activeProfileId);

        const active = profileState.profiles.find(
          (p) => p.id === profileState.activeProfileId,
        );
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
  }, [applyEndpointDraft, setActiveProfileId, setSyncServerBrand, setThemeMode]);

  useEffect(() => {
    let cancelled = false;

    if (!apiClient || !activeProfileId || !activeEndpoint || isEditingEndpoint) {
      return () => {
        cancelled = true;
      };
    }

    const profileId = activeProfileId;
    const endpoint = activeEndpoint;
    const client = apiClient;

    // 切站时先解除旧服务器的身份绑定，再向新服务器发任何请求；
    // 同一服务器的重新校验（例如取消“添加服务器”）保留在线会话。
    if (!isSessionBoundToProfile(sessionRef.current, profileId)) {
      applySession(null);
    }
    setRestoreError(null);

    async function restoreSession() {
      try {
        const [credResult] = await Promise.all([
          loadAuthCredentialsResult(profileId, endpoint),
          refreshProfileBranding(client, profileId, () => cancelled, { markConnected: true }),
        ]);
        if (cancelled || activeProfileIdRef.current !== profileId) return;

        if (credResult.status === "error") {
          console.warn(
            "[AIChat Mobile] Failed to read auth credentials from SecureStore:",
            credResult.error,
          );
          setRestoreError("无法读取本机安全凭据存储，请重试或重新登录。");
          return;
        }

        if (credResult.status === "missing") {
          return;
        }

        const loaded = credResult.credentials;

        // 恢复期间先用“作用域明确”的暂存双 token 请求 /api/auth/me；
        // 若 accessToken 已过期，client 会利用 refreshToken 透明无感刷新后再重放。
        credentialsRef.current = { profileId, credentials: loaded };
        const user = await client.getCurrentUser();
        if (cancelled || activeProfileIdRef.current !== profileId) return;

        const latest = credentialsForProfile(credentialsRef.current, profileId) ?? loaded;
        applySession({
          profileId,
          token: latest.accessToken,
          refreshToken: latest.refreshToken ?? null,
          accessExpiresAt: latest.accessExpiresAt ?? null,
          refreshExpiresAt: latest.refreshExpiresAt ?? null,
          sessionId: latest.sessionId ?? null,
          user,
        });
        setAuthNotice(null);
      } catch (error) {
        if (cancelled) return;
        if (shouldDiscardStoredToken(error)) {
          // 终端 401 已由 onUnauthorized 按“失败的是哪一份凭证”处理（含按需删除存储与提示）；
          // 这里不再无条件删除，避免同服务器重新登录后的新凭证被迟到的旧 401 清掉。
          return;
        }
        // 离线、超时、代理异常或服务端 5xx：保留已保存凭证，交给用户或前台恢复重试。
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
    setRestoreError,
  ]);

  useEffect(() => {
    if (isEditingEndpoint || !apiClient || !activeProfileId) {
      return;
    }

    let cancelled = false;
    let prevState: AppStateStatus = AppState.currentState;
    const profileId = activeProfileId;

    const subscription = AppState.addEventListener("change", (nextState) => {
      const wasBackground = prevState === "background" || prevState === "inactive";
      prevState = nextState;
      if (wasBackground && nextState === "active") {
        // 冷启动若曾因 Doze/离线卡在 RestoreFailureView，回到前台时自动重试恢复。
        if (restoreErrorRef.current) {
          setRestoreError(null);
          setRestoredProfileId(null);
          setRestoreNonce((value) => value + 1);
          return;
        }

        // 回前台按 F7 刷新公开品牌：强制绕过 30s 读缓存，其余调用保持普通读取的去重。
        void refreshProfileBranding(apiClient, profileId, () => cancelled, { forceRefresh: true });
        if (isSessionBoundToProfile(sessionRef.current, profileId)) {
          void apiClient.ensureFreshSession().catch(() => undefined);
        }
      }
    });

    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [activeProfileId, apiClient, isEditingEndpoint, refreshProfileBranding, setRestoreError]);

  const handleUpdatePreferences = useCallback(
    (patch: Partial<MobilePreferences>) => {
      const next = { ...preferencesRef.current, ...patch };
      preferencesRef.current = next;
      setPreferences(next);
      if (patch.hapticsEnabled !== undefined) {
        setHapticsEnabled(patch.hapticsEnabled);
      }
      // 偏好是主题的唯一来源：设置页改了模式或品牌同步开关，主题必须当场跟随。
      if (patch.themeMode !== undefined) {
        setThemeMode(patch.themeMode);
      }
      if (patch.syncServerBrand !== undefined) {
        setSyncServerBrand(patch.syncServerBrand);
      }
      void saveMobilePreferences(next).catch(() => undefined);
    },
    [setSyncServerBrand, setThemeMode],
  );

  useEffect(() => {
    if (Platform.OS !== "android" || !preferencesLoaded) return;
    let cancelled = false;
    let prevState: AppStateStatus = AppState.currentState;
    const subscription = AppState.addEventListener("change", (nextState) => {
      const wasBackground = prevState === "background" || prevState === "inactive";
      prevState = nextState;
      if (wasBackground && nextState === "active") {
        void checkMobileClientUpdate({
          manual: false,
          autoCheckEnabled: preferencesRef.current.autoCheckUpdates,
        })
          .then((response) => {
            if (cancelled) return;
            if (response.checked) {
              setUpdateResult(response.result);
              if (response.result.status === "update-available") {
                const visible =
                  preferencesRef.current.autoCheckUpdates && response.shouldPrompt;
                setAvailableUpdate(visible ? response.result.update : null);
                setUpdateBannerDismissed(!visible);
                if (visible) {
                  setUpdateSheetVisible(true);
                }
              } else {
                setAvailableUpdate(null);
              }
            }
          })
          .catch(() => undefined);
      }
    });
    return () => {
      cancelled = true;
      subscription.remove();
    };
  }, [preferencesLoaded]);

  const handleCheckForUpdates = useCallback(async () => {
    const requestId = ++updateCheckRequestRef.current;
    setIsCheckingUpdate(true);
    setUpdateSheetVisible(true);
    try {
      const response = await checkMobileClientUpdate({
        manual: true,
        autoCheckEnabled: preferencesRef.current.autoCheckUpdates,
      });
      if (requestId !== updateCheckRequestRef.current) return;
      if (response.checked) {
        setUpdateResult(response.result);
        if (response.result.status === "update-available") {
          setAvailableUpdate(response.result.update);
          setUpdateBannerDismissed(false);
        } else {
          setAvailableUpdate(null);
        }
      } else if (response.lastResult) {
        setUpdateResult(response.lastResult);
        if (response.lastResult.status === "update-available") {
          setAvailableUpdate(response.lastResult.update);
        }
      } else {
        setUpdateResult({
          status: "error",
          checkedAt: new Date().toISOString(),
          currentVersion: mobileAppVersion,
          code: "network",
          message:
            response.skippedReason === "unsupported-platform"
              ? "当前平台暂不支持在线更新检测。"
              : "未获取到更新检查结果，请稍后重试。",
          releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/latest",
        });
      }
    } catch (error) {
      if (requestId !== updateCheckRequestRef.current) return;
      setUpdateResult({
        status: "error",
        checkedAt: new Date().toISOString(),
        currentVersion: mobileAppVersion,
        code: "network",
        message: error instanceof Error ? error.message : "检查更新失败，请稍后重试。",
        releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/latest",
      });
    } finally {
      if (requestId === updateCheckRequestRef.current) {
        setIsCheckingUpdate(false);
      }
    }
  }, [mobileAppVersion]);

  const handleSkipUpdateVersion = useCallback((version: string) => {
    setUpdateBannerDismissed(true);
    setAvailableUpdate((prev) => (prev?.latestVersion === version ? null : prev));
    void skipMobileUpdateVersion(version).catch(() => undefined);
  }, []);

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
      const tempClient = new MobileApiClient({ endpoint: health.endpoint });
      const branding = await tempClient.getBranding().catch(() => null);
      if (pendingEndpointSave.current !== request) return;
      const saved = await saveProfiles((current) => {
        if (pendingEndpointSave.current !== request) return null;
        request.committing = true;
        setSaveState("saving");
        const { profiles, profile } = upsertServerProfile(current.profiles, {
          endpoint: health.endpoint,
          branding,
        });
        return { profiles, activeProfileId: profile.id };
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
      if (pendingEndpointSave.current === request) pendingEndpointSave.current = null;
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
      setErrorMessage(null);
      setSuccessMessage(null);
      apiClientRef.current?.clearCache?.();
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
        apiClientRef.current?.clearCache?.();
        await clearAuthToken(profileId).catch(() => undefined);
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
      const creds: StoredAuthCredentials = {
        accessToken: authSession.token,
        refreshToken: authSession.refreshToken ?? null,
        accessExpiresAt: authSession.accessExpiresAt ?? null,
        refreshExpiresAt: authSession.refreshExpiresAt ?? null,
        sessionId: authSession.sessionId ?? null,
      };

      // 登录结果归属到发起登录的那台服务器；写入失败重试一次，仍失败则告警而不是静默丢弃。
      let persisted = false;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          await saveAuthCredentials(creds, profileId);
          persisted = true;
          break;
        } catch (error) {
          if (attempt === 1) {
            console.warn("[AIChat Mobile] Failed to save auth credentials to SecureStore:", error);
          }
        }
      }
      if (activeProfileIdRef.current !== profileId) return;

      applySession({
        profileId,
        token: creds.accessToken,
        refreshToken: creds.refreshToken,
        accessExpiresAt: creds.accessExpiresAt,
        refreshExpiresAt: creds.refreshExpiresAt,
        sessionId: creds.sessionId,
        user: authSession.user,
      });
      setAuthNotice(null);
      setPersistenceWarning(
        persisted
          ? null
          : "登录成功，但本机安全存储写入失败；应用重启后可能需要重新登录。",
      );
      setRestoredProfileId(profileId);
      setRestoreError(null);
      setErrorMessage(null);
      setSuccessMessage(null);
    },
    [activeProfileId, applySession, setRestoreError],
  );

  const handleLogout = useCallback(async () => {
    const profileId = activeProfileIdRef.current;
    setIsLoggingOut(true);
    try {
      if (apiClient) {
        await apiClient.logout();
      }
    } catch {
      // 本地清理优先：服务端登出失败不阻塞用户退出。
    } finally {
      apiClient?.clearCache?.();
      if (profileId) {
        await clearAuthToken(profileId).catch(() => undefined);
      }
      // 仅当用户未在登出请求途中切换到其它服务器时，才清空当前界面的在线会话。
      if (activeProfileIdRef.current === profileId) {
        applySession(null);
        setRestoreError(null);
        setAuthNotice(null);
        setPersistenceWarning(null);
      }
      setIsLoggingOut(false);
    }
  }, [apiClient, applySession, setRestoreError]);

  const sessionBound = isSessionBoundToProfile(session, activeProfileId);
  const restorePending =
    !isEditingEndpoint &&
    Boolean(activeProfile && apiClient) &&
    !sessionBound &&
    !restoreError &&
    isRestorePending(restoredProfileId, activeProfileId);

  const content = (() => {
    if (isLoadingStored) {
      return <LoadingView message="正在初始化 AIChat Mobile…" />;
    }

    if (restorePending) {
      return <LoadingView message="正在验证服务端与登录状态…" />;
    }

    if (!isEditingEndpoint && activeProfile && apiClient && sessionBound && session) {
      return (
        <WorkspaceScreen
          activeServer={activeProfile}
          apiClient={apiClient}
          availableUpdate={availableUpdate}
          isCheckingUpdate={isCheckingUpdate}
          isLoggingOut={isLoggingOut}
          onCheckForUpdates={() => void handleCheckForUpdates()}
          onDismissPersistenceWarning={() => setPersistenceWarning(null)}
          onDismissUpdateBanner={() => setUpdateBannerDismissed(true)}
          onLogout={() => void handleLogout()}
          onOpenServers={() => setServerManagerOpen(true)}
          onOpenUpdatePrompt={() => setUpdateSheetVisible(true)}
          onUpdatePreferences={handleUpdatePreferences}
          persistenceWarning={persistenceWarning}
          preferences={preferences}
          updateBannerDismissed={updateBannerDismissed}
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
                void clearAuthToken(profileId).catch(() => undefined);
              }
              applySession(null);
              setRestoreError(null);
              setAuthNotice(null);
              setPersistenceWarning(null);
              setRestoredProfileId(profileId);
            }}
            onRetry={() => {
              setRestoreError(null);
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
          noticeMessage={authNotice}
          onAuthenticated={handleAuthenticated}
          onDismissNotice={() => setAuthNotice(null)}
          onEditEndpoint={() => {
            applyEndpointDraft(activeProfile.endpoint);
            setIsEditingEndpoint(true);
            setErrorMessage(null);
            setSuccessMessage(null);
          }}
          serverName={activeProfile.name}
          theme={theme}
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
          activeProfile ? () => {
            if (!replaceEndpointDraft()) return;
            // 若当前服务器尚未建立在线会话（例如从 RestoreFailureView 进入更换服务器后又点返回），
            // 重置 restoredProfileId 以避免在 restoreSession 完成前短暂闪现 AuthScreen。
            if (!isSessionBoundToProfile(sessionRef.current, activeProfile.id)) {
              setRestoredProfileId(null);
            }
            setIsEditingEndpoint(false);
          } : undefined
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
        theme={theme}
      />
    );
  })();

  return (
    <SafeAreaView
      edges={["top", "left", "right"]}
      style={[styles.safeArea, { backgroundColor: theme.background }]}
    >
      <StatusBar style={theme.statusBarStyle} />
      {content}
      <ServerManagerSheet
        activeProfileId={activeProfileId}
        onAddNewServer={() => {
          if (!replaceEndpointDraft()) return;
          setEndpointProtocol(DEFAULT_ENDPOINT_PROTOCOL);
          setEndpointInput("");
          setIsEditingEndpoint(true);
        }}
        onClose={() => setServerManagerOpen(false)}
        onRemoveProfile={(id) => void handleRemoveProfile(id)}
        onSelectProfile={(p) => void handleSelectProfile(p)}
        profiles={profiles}
        theme={theme}
        visible={serverManagerOpen}
      />
      <UpdatePromptSheet
        checking={isCheckingUpdate}
        currentVersion={mobileAppVersion}
        onClose={() => setUpdateSheetVisible(false)}
        onRetry={() => void handleCheckForUpdates()}
        onSkipVersion={handleSkipUpdateVersion}
        result={updateResult}
        visible={updateSheetVisible}
      />
    </SafeAreaView>
  );
}

function LoadingView({ message }: { message: string }) {
  const { theme } = useAppTheme();
  return (
    <View style={styles.centeredScreen}>
      <ActivityIndicator color={theme.primary} size="large" />
      <Text style={[styles.bodyText, { color: theme.mutedForeground }]}>{message}</Text>
    </View>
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
  const { theme } = useAppTheme();
  return (
    <View style={styles.centeredScreen}>
      <Text style={[styles.failureTitle, { color: theme.foreground }]}>无法验证登录状态</Text>
      <Text style={[styles.bodyText, { color: theme.mutedForeground }]}>{message}</Text>
      <View style={styles.failureActions}>
        <Button icon="refresh" label="重试" onPress={onRetry} theme={theme} />
        <Button
          icon="server-network"
          label="更换服务器"
          onPress={onEditServer}
          theme={theme}
          variant="secondary"
        />
        <Button
          icon="account-key-outline"
          label="重新登录"
          onPress={onRelogin}
          theme={theme}
          variant="ghost"
        />
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
  },
  centeredScreen: {
    alignItems: "center",
    flex: 1,
    justifyContent: "center",
    padding: spacing.xl,
    rowGap: spacing.md,
  },
  bodyText: {
    fontSize: 14,
    lineHeight: 20,
    textAlign: "center",
  },
  failureTitle: {
    fontSize: 17,
    fontWeight: "700",
  },
  failureActions: {
    alignSelf: "stretch",
    marginTop: spacing.sm,
    rowGap: spacing.sm,
  },
});
