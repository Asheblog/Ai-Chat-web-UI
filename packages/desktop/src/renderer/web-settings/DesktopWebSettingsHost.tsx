import { useEffect, useLayoutEffect, useMemo, useRef, useState, useTransition } from "react";
import { SlidersHorizontal, Server } from "lucide-react";
import type { ClientUpdateInfo, DesktopPreferences, DesktopUser, ServerProfile, ThemeMode } from "../../shared/types";
import type { DesktopApiClient } from "../api/desktop-api-client";
import { openExternalUrl } from "../components/common/native-helpers";
import { SettingsShell } from "@/components/settings/shell";
import type { SettingsNavItem } from "@/components/settings/nav";
import { resolveSelectTarget, settingsNav } from "@/components/settings/nav";
import { SettingsSearch } from "@/components/settings/components/settings-search";
import { SettingsLocationBanner } from "@/components/settings/components/settings-location-banner";
import { requestFlash } from "@/components/settings/settings-flash-bus";
import { resolveExtensionLeaf } from "@/components/settings/extensions-navigation";
import { DEFAULT_SYSTEM_LEAF, renderSystemLeaf } from "@/components/settings/system-settings-registry";
import { Toaster } from "@/components/ui/toaster";
import { PersonalPreferencesPage } from "@/components/settings/pages/PersonalPreferences";
import { PersonalSecurityPage } from "@/components/settings/pages/PersonalSecurity";
import { PersonalSkillsPage } from "@/components/settings/pages/PersonalSkills";
import { ShareManagementPanel } from "@/components/settings/pages/ShareManagement";
import { AboutPage } from "@/components/settings/pages/About";
import { useAuthStore } from "@/store/auth-store";
import { useModelsStore } from "@/store/models-store";
import { useSettingsStore } from "@/store/settings-store";
import { notifyAuthSessionChanged } from "./desktop-auth-refresh";
import {
  emitDesktopWebSettingsRuntime,
  notifyDesktopThemeMode,
  registerDesktopWebSettingsResetter,
  setDesktopWebSettingsRuntime,
  type DesktopSettingsAuditTab,
} from "./runtime-context";
import { DesktopPreferencesPage, DesktopServerAccountPage } from "./DesktopClientSettingsPages";
import "../styles/web-settings.css";

/** 桌面端宿主的 flash hostId：与 Web 的 "dialog" / "layout" 区分，避免互相消费定位请求。 */
const HOST_ID = "desktop";
const PENDING_AUDIT_TAB_KEY = "__AICHAT_PENDING_AUDIT_TAB__";

type FlashTarget = { leafKey: string; cardKey?: string };

const PERSONAL_LEAVES = new Set([
  "personal.preferences",
  "personal.skills",
  "personal.shares",
  "personal.security",
  "personal.about",
]);
const DESKTOP_LEAVES = new Set(["desktop.preferences", "desktop.server"]);

const DESKTOP_SECTION: SettingsNavItem = {
  key: "desktop",
  label: "桌面客户端",
  children: [
    {
      key: "desktop.preferences",
      label: "桌面与对话偏好",
      icon: <SlidersHorizontal className="h-[1.125rem] w-[1.125rem]" />,
    },
    { key: "desktop.server", label: "服务器与账号", icon: <Server className="h-[1.125rem] w-[1.125rem]" /> },
  ],
};

function collectLeafKeys(items: SettingsNavItem[]): string[] {
  const keys: string[] = [];
  for (const item of items) {
    if (!item.children || item.children.length === 0) keys.push(item.key);
    else keys.push(...collectLeafKeys(item.children));
  }
  return keys;
}

export type DesktopWebSettingsHostProps = {
  apiClient: DesktopApiClient;
  user: DesktopUser;
  activeServer: ServerProfile | null;
  desktopVersion: string;
  preferences: DesktopPreferences;
  initialLeaf?: string;
  isLoggingOut?: boolean;
  onUpdatePreferences: (patch: Partial<DesktopPreferences>) => void;
  onOpenServers: () => void;
  onRequestLogout: () => void;
  onUserUpdated: (user: DesktopUser) => void;
  onBrandingChanged: () => void;
  availableUpdate?: ClientUpdateInfo | null;
  isCheckingUpdate?: boolean;
  onCheckForUpdates?: () => void;
  onOpenUpdateModal?: () => void;
};

function toActorContext(user: DesktopUser) {
  return {
    actor: {
      type: "user" as const,
      id: user.id,
      username: user.username,
      role: user.role,
      status: user.status,
      avatarUrl: user.avatarUrl ?? null,
      personalPrompt: user.personalPrompt ?? null,
      contextEnabled: user.contextEnabled ?? true,
    },
    user: {
      id: user.id,
      username: user.username,
      role: user.role,
      status: user.status,
      createdAt: new Date().toISOString(),
      avatarUrl: user.avatarUrl ?? null,
      personalPrompt: user.personalPrompt ?? null,
      contextEnabled: user.contextEnabled ?? true,
    },
    quota: null,
  };
}

/** 由 leaf key 反推一级分区；未知/非管理员的系统叶子回落个人偏好。 */
function resolveSection(leafKey: string, isAdmin: boolean): string {
  if (DESKTOP_LEAVES.has(leafKey)) return "desktop";
  if (PERSONAL_LEAVES.has(leafKey)) return "personal";
  return isAdmin ? "system" : "personal";
}

function resolveInitialLeaf(initialLeaf: string | undefined, isAdmin: boolean): string {
  if (!initialLeaf) return "personal.preferences";
  if (PERSONAL_LEAVES.has(initialLeaf) || DESKTOP_LEAVES.has(initialLeaf)) return initialLeaf;
  return isAdmin ? initialLeaf : "personal.preferences";
}

function userSignature(user: {
  id: string | number;
  username: string;
  avatarUrl?: string | null;
  personalPrompt?: string | null;
  contextEnabled?: boolean;
}): string {
  return [
    String(user.id),
    user.username,
    user.avatarUrl ?? "",
    user.personalPrompt ?? "",
    String(user.contextEnabled ?? ""),
  ].join("|");
}

export function DesktopWebSettingsHost({
  apiClient,
  user,
  activeServer,
  desktopVersion,
  preferences,
  initialLeaf,
  isLoggingOut = false,
  onUpdatePreferences,
  onOpenServers,
  onRequestLogout,
  onUserUpdated,
  onBrandingChanged,
  availableUpdate = null,
  isCheckingUpdate = false,
  onCheckForUpdates,
  onOpenUpdateModal,
}: DesktopWebSettingsHostProps) {
  const isAdmin = user.role === "ADMIN";
  const startLeaf = resolveInitialLeaf(initialLeaf, isAdmin);
  const [activeMain, setActiveMain] = useState<string>(() => resolveSection(startLeaf, isAdmin));
  const [activeSub, setActiveSub] = useState<string>(startLeaf);
  const [flashTarget, setFlashTarget] = useState<FlashTarget | null>(null);
  const [flashKey, setFlashKey] = useState<string | null>(null);
  const [flashSeq, setFlashSeq] = useState(0);
  const [, startTransition] = useTransition();
  const rootRef = useRef<HTMLDivElement>(null);
  const authHydratedRef = useRef(false);
  const lastUserSignatureRef = useRef<string>(userSignature(user));
  // 首次拿到非空系统设置时只记基线，不回写品牌色（否则打开设置会无谓重建品牌）。
  const brandingSignatureRef = useRef<string | null>(null);

  // 运行时上下文必须在子组件首次 effect 之前就绪：渲染期静默写入，提交后再广播。
  setDesktopWebSettingsRuntime(
    {
      apiClient,
      profileId: activeServer?.id ?? null,
      endpoint: activeServer?.endpoint ?? null,
      allowInsecure: activeServer?.allowInsecure,
      themeMode: preferences.themeMode,
      onChangeThemeMode: (mode: ThemeMode) => onUpdatePreferences({ themeMode: mode }),
      onNavigateSettingsLeaf: (leafKey: string, options?: { auditTab?: DesktopSettingsAuditTab; cardKey?: string }) => {
        if (options?.auditTab && typeof window !== "undefined") {
          (window as unknown as Record<string, unknown>)[PENDING_AUDIT_TAB_KEY] = options.auditTab;
          window.dispatchEvent(new CustomEvent("aichat:logs-audit-tab", { detail: { tab: options.auditTab } }));
        }
        navigateToLeaf(leafKey, options?.cardKey);
      },
    },
    { silent: true },
  );

  // 提交后广播：主题三元组（next-themes 适配层）跟随桌面偏好变化。
  useLayoutEffect(() => {
    emitDesktopWebSettingsRuntime();
    notifyDesktopThemeMode();
  }, [preferences.themeMode, activeServer?.id, activeServer?.endpoint, apiClient]);

  // 设置页里分享链接需要站点地址；宿主负责提供，避免 file:// 下的 "null"。
  useLayoutEffect(() => {
    const holder = window as unknown as { __AICHAT_PUBLIC_ORIGIN__?: string };
    if (activeServer?.endpoint) {
      holder.__AICHAT_PUBLIC_ORIGIN__ = activeServer.endpoint;
    } else {
      delete holder.__AICHAT_PUBLIC_ORIGIN__;
    }
    return () => {
      delete holder.__AICHAT_PUBLIC_ORIGIN__;
    };
  }, [activeServer?.endpoint]);

  // 进入设置即把真实账号写入 Web 设置的状态源，避免先渲染成匿名 / 非管理员。
  useEffect(() => {
    const store = useAuthStore.getState();
    store.setActorContext(toActorContext(user) as never);
    authHydratedRef.current = true;
    void store.fetchActor({ force: true }).catch(() => undefined);
    if (isAdmin) {
      void useSettingsStore.getState().fetchSystemSettings().catch(() => undefined);
    }
    // 只在身份或服务器变化时重新水合。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.id, user.username, user.role, activeServer?.id, isAdmin]);

  // 登出 / 切站时清掉 Web 设置域状态。resetter 常驻：宿主卸载（关闭设置）后仍需可清理。
  useEffect(() => {
    registerDesktopWebSettingsResetter(() => {
      void notifyAuthSessionChanged();
      useAuthStore.getState().setActorContext(null);
      useSettingsStore.setState({
        systemSettings: null,
        isLoading: false,
        error: null,
        publicBrandText: null,
        publicBrandTheme: null,
        assistantAvatarUrl: null,
      } as never);
      useModelsStore.getState().clear();
      try {
        window.localStorage.removeItem("auth-storage");
        window.localStorage.removeItem("settings-storage");
        window.localStorage.removeItem("settings:lastMain");
        window.localStorage.removeItem("settings:lastSub");
      } catch {
        // 存储不可用时忽略
      }
    });
  }, []);

  // 设置页内的改名 / 头像 / 个人提示词改动回写给桌面端，保持标题栏与聊天气泡一致。
  useEffect(() => {
    const unsubscribe = useAuthStore.subscribe((state) => {
      if (!authHydratedRef.current || !state.user) return;
      if (String(state.user.id) !== String(user.id)) return;
      const signature = userSignature(state.user);
      if (signature === lastUserSignatureRef.current) return;
      lastUserSignatureRef.current = signature;
      onUserUpdated({
        ...user,
        username: state.user.username,
        role: state.user.role,
        status: state.user.status,
        avatarUrl: state.user.avatarUrl ?? null,
        personalPrompt: state.user.personalPrompt ?? null,
        contextEnabled: state.user.contextEnabled ?? true,
      } as DesktopUser);
    });
    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user.id]);

  // 品牌名 / 品牌色保存后刷新桌面端缓存的站点品牌。
  useEffect(() => {
    const unsubscribe = useSettingsStore.subscribe((state) => {
      const settings = state.systemSettings;
      if (!settings) return;
      const signature = [
        state.publicBrandText ?? settings.brandText ?? "",
        settings.brandPrimary ?? "",
        settings.brandPrimaryForeground ?? "",
        settings.brandBackground ?? "",
        settings.brandSurface ?? "",
        settings.brandForeground ?? "",
        settings.brandMutedForeground ?? "",
      ].join("|");
      if (brandingSignatureRef.current === null) {
        brandingSignatureRef.current = signature;
        return;
      }
      if (signature === brandingSignatureRef.current) return;
      brandingSignatureRef.current = signature;
      onBrandingChanged();
    });
    return unsubscribe;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 设置页里的外链统一交给系统浏览器（渲染器禁止 window.open / 站外导航）。
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const onClick = (event: MouseEvent) => {
      const anchor = (event.target as HTMLElement | null)?.closest?.("a[href]") as HTMLAnchorElement | null;
      if (!anchor) return;
      const href = anchor.getAttribute("href") ?? "";
      if (!/^https?:\/\//i.test(href)) return;
      event.preventDefault();
      void openExternalUrl(href);
    };
    root.addEventListener("click", onClick);
    return () => root.removeEventListener("click", onClick);
  }, []);

  const navTree = useMemo<SettingsNavItem[]>(() => {
    const personal = settingsNav.find((item) => item.key === "personal");
    const system = settingsNav.find((item) => item.key === "system");
    const tree: SettingsNavItem[] = [];
    if (personal) tree.push(personal);
    if (system && isAdmin) tree.push(system);
    tree.push(DESKTOP_SECTION);
    // 非管理员没有系统设置，避免导航里出现空分组。
    return tree.filter((item) => !item.children || item.children.length > 0);
  }, [isAdmin]);

  const navigateToLeaf = (leafKey: string, cardKey?: string, options?: { flash?: boolean }) => {
    const target = resolveSelectTarget(navTree, leafKey);
    if (!target) {
      // 非管理员访问系统叶子、或陈旧链接：回落个人偏好，避免停在空白页。
      setActiveMain("personal");
      setActiveSub("personal.preferences");
      return;
    }
    setActiveMain(target.main);
    setActiveSub(target.sub);
    if (target.main === "system" && (options?.flash || cardKey)) {
      triggerFlash(target.sub, cardKey);
    }
  };

  // 搜索 / 概览跳转的定位请求只在这里发一次（bus + 已挂载页面的事件）。
  const triggerFlash = (leafKey: string, cardKey?: string) => {
    const flash = { leafKey, cardKey };
    setFlashTarget(flash);
    setFlashKey(leafKey);
    setFlashSeq((seq) => seq + 1);
    requestFlash({ ...flash, hostId: HOST_ID });
    window.dispatchEvent(
      new CustomEvent("aichat:settings-flash-card", { detail: { ...flash, hostId: HOST_ID } }),
    );
  };

  // 概览「打开 / 进入」、搜索跳转与日志链接都通过该事件切换页面。
  useEffect(() => {
    const onSelect = (event: Event) => {
      const detail = (event as CustomEvent<{ key?: string; cardKey?: string; origin?: string; hostId?: string }>)
        .detail;
      if (!detail?.key) return;
      if (detail.hostId && detail.hostId !== HOST_ID) return;
      const leafKey = resolveExtensionLeaf(detail.key, detail.cardKey);
      const shouldFlash = detail.origin === "search" || Boolean(detail.cardKey);
      navigateToLeaf(leafKey, detail.cardKey, { flash: shouldFlash });
    };
    window.addEventListener("aichat:system-settings-select", onSelect as EventListener);
    return () => window.removeEventListener("aichat:system-settings-select", onSelect as EventListener);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [navTree]);

  const handleChangeMain = (key: string) => {
    if (key === "system" && !isAdmin) return;
    setActiveMain(key);
    if (key === "system") {
      setActiveSub(DEFAULT_SYSTEM_LEAF);
      return;
    }
    const group = navTree.find((item) => item.key === key);
    const firstLeaf = group?.children?.[0]?.key ?? collectLeafKeys(group?.children ?? [])[0];
    if (firstLeaf) setActiveSub(firstLeaf);
  };

  const renderContent = () => {
    switch (activeSub) {
      case "personal.preferences":
        return <PersonalPreferencesPage />;
      case "personal.skills":
        return <PersonalSkillsPage />;
      case "personal.shares":
        return <ShareManagementPanel />;
      case "personal.security":
        return <PersonalSecurityPage />;
      case "personal.about":
        return <AboutPage />;
      case "desktop.preferences":
        return (
          <DesktopPreferencesPage onUpdatePreferences={onUpdatePreferences} preferences={preferences} />
        );
      case "desktop.server":
        return (
          <DesktopServerAccountPage
            activeServer={activeServer}
            apiClient={apiClient}
            availableUpdate={availableUpdate}
            desktopVersion={desktopVersion}
            isCheckingUpdate={isCheckingUpdate}
            isLoggingOut={isLoggingOut}
            onCheckForUpdates={onCheckForUpdates}
            onOpenServers={onOpenServers}
            onOpenUpdateModal={onOpenUpdateModal}
            onRequestLogout={onRequestLogout}
            user={user}
          />
        );
      default:
        break;
    }
    const systemContent = renderSystemLeaf(activeSub, HOST_ID);
    if (systemContent) return systemContent;
    return (
      <div className="v2-panel-soft p-6 text-sm text-muted-foreground">当前账户无法访问该设置</div>
    );
  };

  return (
    <div className="web-settings-root" ref={rootRef}>
      <SettingsShell
        activeMain={activeMain}
        activeSub={activeSub}
        flashKey={flashKey}
        mode="nested"
        navTop={isAdmin ? <SettingsSearch /> : undefined}
        onChangeMain={(key) => startTransition(() => handleChangeMain(key))}
        onChangeSub={(key) => startTransition(() => navigateToLeaf(key))}
        onFlashDone={() => setFlashKey(null)}
        rootLayout="sections"
        showNavTitle={false}
        title="设置"
        tree={navTree}
      >
        {flashTarget ? (
          <SettingsLocationBanner key={flashSeq} cardKey={flashTarget.cardKey} leafKey={flashTarget.leafKey} />
        ) : null}
        {renderContent()}
      </SettingsShell>
      <Toaster />
    </div>
  );
}

export default DesktopWebSettingsHost;
