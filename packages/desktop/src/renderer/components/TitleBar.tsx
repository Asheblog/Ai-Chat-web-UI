import { ArrowUpCircle, Monitor, Moon, MoreHorizontal, PanelLeft, Settings, Sun } from "lucide-react";
import { useEffect, useRef, useState, type Ref } from "react";
import type { ServerProfile, ThemeMode } from "../../shared/types";
import { formatEndpointBadge } from "../domain/branding";
import { AppMark } from "./common/AppMark";

const NEXT_THEME_MODE: Record<ThemeMode, ThemeMode> = {
  system: "light",
  light: "dark",
  dark: "system",
};

const THEME_MODE_LABELS: Record<ThemeMode, string> = {
  system: "跟随系统",
  light: "浅色模式",
  dark: "深色模式",
};

export function TitleBar({
  platform,
  activeProfile,
  themeMode,
  onChangeThemeMode,
  showSidebarToggle = false,
  sidebarOpen = false,
  onToggleSidebar,
  showSettingsButton = false,
  settingsActive = false,
  headerRef,
  onOpenSettings,
  onOpenServers,
  availableUpdateVersion = null,
  onOpenUpdateModal,
}: {
  platform: string;
  activeProfile: ServerProfile | null;
  themeMode: ThemeMode;
  onChangeThemeMode: (next: ThemeMode) => void;
  showSidebarToggle?: boolean;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  showSettingsButton?: boolean;
  settingsActive?: boolean;
  headerRef?: Ref<HTMLElement>;
  onOpenSettings?: () => void;
  onOpenServers: () => void;
  availableUpdateVersion?: string | null;
  onOpenUpdateModal?: () => void;
}) {
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const [moreMenuOpen, setMoreMenuOpen] = useState(false);

  useEffect(() => {
    const unsubscribe = window.aichatDesktop?.window?.onMenuState?.((open) => {
      setMoreMenuOpen(open);
    });
    return () => {
      unsubscribe?.();
    };
  }, []);

  const brandLabel = formatEndpointBadge(activeProfile?.brandText ?? null);
  const ThemeIcon = themeMode === "dark" ? Moon : themeMode === "light" ? Sun : Monitor;
  const nextMode = NEXT_THEME_MODE[themeMode];

  const handleOpenMoreMenu = () => {
    const rect = moreButtonRef.current?.getBoundingClientRect();
    const right = rect ? Math.round(rect.right) : 120;
    const compact = typeof window !== "undefined" ? window.innerWidth < 768 : false;
    void window.aichatDesktop?.window?.openMoreMenu?.({ right, compact });
  };

  return (
    <header ref={headerRef} className="titlebar" data-platform={platform}>
      <div className="titlebar-left">
        {showSidebarToggle && onToggleSidebar ? (
          <button
            aria-expanded={sidebarOpen}
            aria-label={sidebarOpen ? "收起会话侧栏" : "展开会话侧栏"}
            className="titlebar-icon-btn titlebar-interactive"
            onClick={onToggleSidebar}
            title={sidebarOpen ? "收起侧栏 (Ctrl/Cmd+B)" : "展开侧栏 (Ctrl/Cmd+B)"}
            type="button"
          >
            <PanelLeft size={16} />
          </button>
        ) : null}

        <div className="titlebar-brand">
          <AppMark size={19} />
          <span className="titlebar-brand-name">{brandLabel}</span>
        </div>
      </div>

      <div className="titlebar-right titlebar-interactive">
        {activeProfile ? (
          <button
            aria-label={`当前服务器：${activeProfile.name || activeProfile.endpoint}，点击管理`}
            className="titlebar-server-pill"
            onClick={onOpenServers}
            title={activeProfile.endpoint}
            type="button"
          >
            <span className="status-dot" />
            <span className="titlebar-server-name">
              {activeProfile.name || activeProfile.endpoint}
            </span>
          </button>
        ) : null}

        {availableUpdateVersion && onOpenUpdateModal ? (
          <button
            aria-label={`发现新版本 v${availableUpdateVersion}，点击查看升级`}
            className="titlebar-update-pill"
            onClick={onOpenUpdateModal}
            title={`发现新版本 v${availableUpdateVersion}`}
            type="button"
          >
            <ArrowUpCircle size={14} />
            <span className="titlebar-update-text">新版本 v{availableUpdateVersion}</span>
          </button>
        ) : null}

        <button
          aria-label={`切换主题，当前为${THEME_MODE_LABELS[themeMode]}`}
          className="titlebar-icon-btn"
          onClick={() => onChangeThemeMode(nextMode)}
          title={`主题：${THEME_MODE_LABELS[themeMode]}（点击切换）`}
          type="button"
        >
          <ThemeIcon size={15} />
        </button>

        {showSettingsButton && onOpenSettings ? (
          <button
            aria-label="打开设置"
            className="titlebar-icon-btn"
            data-active={settingsActive ? "true" : "false"}
            onClick={(event) => {
              event.currentTarget.focus();
              onOpenSettings();
            }}
            title="设置与偏好"
            type="button"
          >
            <Settings size={15} />
          </button>
        ) : null}

        <button
          ref={moreButtonRef}
          aria-expanded={moreMenuOpen}
          aria-label="更多桌面菜单"
          className="titlebar-icon-btn"
          onClick={handleOpenMoreMenu}
          title="应用菜单"
          type="button"
        >
          <MoreHorizontal size={16} />
        </button>
      </div>
    </header>
  );
}
