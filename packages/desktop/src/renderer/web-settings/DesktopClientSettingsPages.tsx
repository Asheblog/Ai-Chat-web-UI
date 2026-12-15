import { useEffect, useState } from "react";
import { Download, RefreshCw, Server, Settings2, Bell, Keyboard, Sparkles, MessageSquare, ExternalLink, LogOut } from "lucide-react";
import type { ClientUpdateInfo, AppInfo, DesktopPreferences, DesktopUser, SendKeyMode, ServerProfile } from "../../shared/types";
import type { DesktopApiClient } from "../api/desktop-api-client";
import { Button } from "../components/common/Primitives";
import { openExternalUrl } from "../components/common/native-helpers";

// 直接复用 Web 设置页的排版语义，保证桌面专属页与 Web 个人 / 系统设置视觉一致。
import { Badge } from "@/components/ui/badge";
import { Switch } from "@/components/ui/switch";
import { SettingRow } from "@/components/settings/components/setting-row";
import {
  SETTINGS_CARD,
  SETTINGS_CARD_BODY,
  SETTINGS_CARD_DESCRIPTION,
  SETTINGS_CARD_HEADER,
  SETTINGS_CARD_TITLE,
} from "@/components/settings/components/settings-surfaces";
import { cn } from "@/lib/utils";

export type DesktopClientPageProps = {
  preferences: DesktopPreferences;
  onUpdatePreferences: (patch: Partial<DesktopPreferences>) => void;
  user: DesktopUser;
  activeServer: ServerProfile | null;
  desktopVersion: string;
  apiClient: DesktopApiClient;
  onOpenServers: () => void;
  /** 交给 SettingsView 的 ConfirmModal 做二次确认，避免弹窗内再嵌一层确认。 */
  onRequestLogout: () => void;
  isLoggingOut?: boolean;
  availableUpdate?: ClientUpdateInfo | null;
  isCheckingUpdate?: boolean;
  onCheckForUpdates?: () => void;
  onOpenUpdateModal?: () => void;
};

const SEND_KEY_OPTIONS: Array<{ value: SendKeyMode; label: string; hint: string }> = [
  { value: "enter", label: "Enter 发送", hint: "Shift+Enter 换行" },
  { value: "ctrl_enter", label: "Ctrl/Cmd + Enter", hint: "Enter 换行" },
];

function CardHeader({
  icon,
  title,
  description,
}: {
  icon: React.ReactNode;
  title: string;
  description: string;
}) {
  return (
    <div className={SETTINGS_CARD_HEADER}>
      <div className="flex min-w-0 items-start gap-3">
        <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-md bg-surface-subtle text-ink-tertiary">
          {icon}
        </span>
        <div className="min-w-0">
          <h2 className={SETTINGS_CARD_TITLE}>{title}</h2>
          <p className={SETTINGS_CARD_DESCRIPTION}>{description}</p>
        </div>
      </div>
    </div>
  );
}

/** 桌面客户端专属：外观与桌面交互、新对话默认能力。 */
export function DesktopPreferencesPage({
  preferences,
  onUpdatePreferences,
}: Pick<DesktopClientPageProps, "preferences" | "onUpdatePreferences">) {
  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold tracking-[-0.3px] text-foreground">桌面与对话偏好</h1>

      <section className={SETTINGS_CARD}>
        <CardHeader
          description="只影响本机客户端的交互方式，不写入服务端"
          icon={<Settings2 className="h-4 w-4" aria-hidden="true" />}
          title="外观与桌面交互"
        />
        <div className={cn(SETTINGS_CARD_BODY, "space-y-4")}>
          <SettingRow description="浅色同步主色与纸面配色，深色仅同步主信号色" title="同步服务端品牌色">
            <Switch
              aria-label="同步服务端品牌色"
              checked={preferences.syncServerBrand}
              onCheckedChange={(next) => onUpdatePreferences({ syncServerBrand: next })}
            />
          </SettingRow>

          <SettingRow
            description={SEND_KEY_OPTIONS.find((item) => item.value === preferences.sendKeyMode)?.hint}
            title={
              <span className="inline-flex items-center gap-2">
                <Keyboard className="h-4 w-4 text-ink-tertiary" aria-hidden="true" />
                发送消息快捷键
              </span>
            }
          >
            <div
              aria-label="发送快捷键"
              className="inline-flex gap-1 rounded-lg border border-border bg-surface-subtle p-1"
              role="group"
            >
              {SEND_KEY_OPTIONS.map((option) => {
                const active = preferences.sendKeyMode === option.value;
                return (
                  <button
                    aria-pressed={active}
                    className={cn(
                      "inline-flex h-7 items-center justify-center whitespace-nowrap rounded-md border px-2.5 text-[13px] transition-colors duration-[160ms]",
                      active
                        ? "border-border bg-surface font-medium text-foreground"
                        : "border-transparent text-ink-secondary hover:text-foreground",
                    )}
                    key={option.value}
                    onClick={() => onUpdatePreferences({ sendKeyMode: option.value })}
                    type="button"
                  >
                    {option.label}
                  </button>
                );
              })}
            </div>
          </SettingRow>

          <SettingRow
            description="窗口处于后台时，回答完成后发送系统通知"
            title={
              <span className="inline-flex items-center gap-2">
                <Bell className="h-4 w-4 text-ink-tertiary" aria-hidden="true" />
                桌面完成通知
              </span>
            }
          >
            <Switch
              aria-label="桌面完成通知"
              checked={preferences.desktopNotifications}
              onCheckedChange={(next) => onUpdatePreferences({ desktopNotifications: next })}
            />
          </SettingRow>

          <SettingRow
            description="点击关闭按钮时隐藏到系统托盘（macOS 为菜单栏），右键托盘图标可彻底退出"
            title="关闭窗口时最小化到托盘"
          >
            <Switch
              aria-label="关闭窗口时最小化到托盘"
              checked={preferences.closeToTray}
              onCheckedChange={(next) => onUpdatePreferences({ closeToTray: next })}
            />
          </SettingRow>

          <SettingRow
            description="启动时向 GitHub Releases 检查新版本，发现更新时自动提示升级"
            title={
              <span className="inline-flex items-center gap-2">
                <Download className="h-4 w-4 text-ink-tertiary" aria-hidden="true" />
                启动时自动检查更新
              </span>
            }
          >
            <Switch
              aria-label="启动时自动检查更新"
              checked={preferences.autoCheckUpdates}
              onCheckedChange={(next) => onUpdatePreferences({ autoCheckUpdates: next })}
            />
          </SettingRow>
        </div>
      </section>

      <section className={SETTINGS_CARD}>
        <CardHeader
          description="仅影响新建对话的默认状态，可在输入框下方按会话随时切换"
          icon={<Sparkles className="h-4 w-4" aria-hidden="true" />}
          title="新对话默认能力"
        />
        <div className={cn(SETTINGS_CARD_BODY, "space-y-4")}>
          <SettingRow
            description="新建对话时默认开启推理思维链"
            title={
              <span className="inline-flex items-center gap-2">
                <Sparkles className="h-4 w-4 text-ink-tertiary" aria-hidden="true" />
                新对话默认深度思考
              </span>
            }
          >
            <Switch
              aria-label="新对话默认深度思考"
              checked={preferences.defaultReasoningEnabled}
              onCheckedChange={(next) => onUpdatePreferences({ defaultReasoningEnabled: next })}
            />
          </SettingRow>
          <SettingRow
            description="关闭时折叠为单行摘要；开启后默认展开时间轴与正文"
            title="默认展开思维链"
          >
            <Switch
              aria-label="默认展开思维链"
              checked={preferences.defaultCotExpanded}
              onCheckedChange={(next) => onUpdatePreferences({ defaultCotExpanded: next })}
            />
          </SettingRow>
          <SettingRow description="新建对话时默认启用内置联网搜索" title="新对话默认联网搜索">
            <Switch
              aria-label="新对话默认联网搜索"
              checked={preferences.defaultWebSearchEnabled}
              onCheckedChange={(next) => onUpdatePreferences({ defaultWebSearchEnabled: next })}
            />
          </SettingRow>
        </div>
      </section>
    </div>
  );
}

/** 桌面客户端专属：当前服务器与账号、服务端 / 客户端版本、退出登录。 */
export function DesktopServerAccountPage({
  user,
  activeServer,
  desktopVersion,
  apiClient,
  onOpenServers,
  onRequestLogout,
  isLoggingOut = false,
  availableUpdate = null,
  isCheckingUpdate = false,
  onCheckForUpdates,
  onOpenUpdateModal,
}: Pick<
  DesktopClientPageProps,
  | "user"
  | "activeServer"
  | "desktopVersion"
  | "apiClient"
  | "onOpenServers"
  | "onRequestLogout"
  | "isLoggingOut"
  | "availableUpdate"
  | "isCheckingUpdate"
  | "onCheckForUpdates"
  | "onOpenUpdateModal"
>) {
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const isAdmin = user.role === "ADMIN";
  const userInitial = (user.username.trim()[0] ?? "U").toUpperCase();
  const serverDisplayName = activeServer?.name || activeServer?.endpoint || "未连接服务器";

  useEffect(() => {
    let active = true;
    apiClient
      .getAppInfo()
      .then((info) => {
        if (active) setAppInfo(info);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [apiClient]);

  return (
    <div className="space-y-4">
      <h1 className="text-2xl font-semibold tracking-[-0.3px] text-foreground">服务器与账号</h1>

      <section className={SETTINGS_CARD}>
        <CardHeader
          description="当前登录身份与本机连接的服务器"
          icon={<Server className="h-4 w-4" aria-hidden="true" />}
          title="账号信息"
        />
        <div className={cn(SETTINGS_CARD_BODY, "space-y-4")}>
          <SettingRow
            description={activeServer?.endpoint ?? "尚未选择服务器"}
            title={
              <span className="inline-flex items-center gap-2">
                <span
                  aria-hidden="true"
                  className="flex h-7 w-7 items-center justify-center rounded-full bg-signal-soft text-[12px] font-semibold text-signal-text"
                >
                  {userInitial}
                </span>
                {user.username}
                <Badge variant={isAdmin ? "default" : "secondary"}>{isAdmin ? "管理员" : "成员"}</Badge>
              </span>
            }
          >
            <span className="text-[13px] text-ink-secondary">{serverDisplayName}</span>
          </SettingRow>

          <SettingRow description="当前服务器对外地址" title="服务器地址">
            <span className="num-mono max-w-full truncate text-[12.5px] text-ink-secondary" title={activeServer?.endpoint}>
              {activeServer?.endpoint || "-"}
            </span>
          </SettingRow>

          <SettingRow description="由服务端 /api/settings/app-info 提供" title="服务端版本">
            <span className="num-mono text-[12.5px] text-ink-secondary">{appInfo?.version || "未提供"}</span>
          </SettingRow>

          <SettingRow description="当前安装的桌面客户端" title="客户端版本">
            <div className="inline-flex flex-wrap items-center justify-end gap-2">
              {availableUpdate ? (
                <Badge variant="default">有新版本 v{availableUpdate.latestVersion}</Badge>
              ) : null}
              <span className="num-mono text-[12.5px] text-ink-secondary">{desktopVersion}</span>
              {onCheckForUpdates || onOpenUpdateModal ? (
                <Button
                  icon={availableUpdate ? <Download size={14} /> : <RefreshCw size={14} />}
                  label={availableUpdate ? "查看更新" : "检查更新"}
                  loading={isCheckingUpdate}
                  onClick={
                    availableUpdate && onOpenUpdateModal
                      ? onOpenUpdateModal
                      : (onCheckForUpdates ?? onOpenUpdateModal)
                  }
                  size="sm"
                  variant={availableUpdate ? "signal" : "secondary"}
                />
              ) : null}
            </div>
          </SettingRow>
        </div>
      </section>

      <section className={SETTINGS_CARD}>
        <CardHeader
          description="切换服务器会清理本机当前站的登录状态与媒体缓存"
          icon={<MessageSquare className="h-4 w-4" aria-hidden="true" />}
          title="服务器与登录"
        />
        <div className={cn(SETTINGS_CARD_BODY, "flex flex-wrap items-center gap-2")}>
          <Button
            icon={<Server size={14} />}
            label="管理或切换服务器"
            onClick={onOpenServers}
            size="sm"
            variant="secondary"
          />
          <Button
            disabled={!activeServer?.endpoint}
            icon={<ExternalLink size={14} />}
            label="在浏览器中打开 Web 端"
            onClick={() => {
              if (activeServer?.endpoint) {
                void openExternalUrl(activeServer.endpoint);
              }
            }}
            size="sm"
            variant="secondary"
          />
        </div>
      </section>

      <section className={SETTINGS_CARD}>
        <CardHeader
          description="退出后将清除本设备保存的登录凭证，但保留服务器配置"
          icon={<LogOut className="h-4 w-4" aria-hidden="true" />}
          title="危险操作"
        />
        <div className={cn(SETTINGS_CARD_BODY, "space-y-3")}>
          <Button
            disabled={isLoggingOut}
            icon={<LogOut size={14} />}
            label="退出当前账号"
            loading={isLoggingOut}
            onClick={onRequestLogout}
            size="sm"
            variant="danger"
          />
        </div>
      </section>
    </div>
  );
}
