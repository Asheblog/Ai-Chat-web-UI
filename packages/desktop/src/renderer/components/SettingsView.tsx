import {
  ArrowLeft,
  ExternalLink,
  Loader2,
  LogOut,
  RefreshCw,
  Server,
  UploadCloud,
} from "lucide-react";
import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type {
  AppInfo,
  DesktopPreferences,
  DesktopUser,
  SendKeyMode,
  ServerProfile,
  ThemeMode,
} from "../../shared/types";
import type { DesktopApiClient } from "../api/desktop-api-client";
import {
  canSubmitPersonalSettings,
  initialPersonalSettingsState,
  personalSettingsReducer,
  type PersonalSettingsAction,
  type PersonalSettingsState,
  type PersonalSettingsStatus,
} from "../domain/personal-settings-state";
import {
  Button,
  ConfirmModal,
  IconButton,
  SegmentedControl,
  SurfaceCard,
  SwitchRow,
} from "./common/Primitives";
import { openExternalUrl } from "./common/native-helpers";

export {
  canSubmitPersonalSettings,
  initialPersonalSettingsState,
  personalSettingsReducer,
  type PersonalSettingsAction,
  type PersonalSettingsState,
  type PersonalSettingsStatus,
};

export function SettingsView({
  apiClient,
  user,
  activeServer,
  desktopVersion = "1.0.0",
  preferences,
  onUpdatePreferences,
  onOpenServers,
  onLogout,
  onBack,
  isLoggingOut,
}: {
  apiClient: DesktopApiClient;
  user: DesktopUser;
  activeServer: ServerProfile | null;
  desktopVersion?: string;
  preferences: DesktopPreferences;
  onUpdatePreferences: (patch: Partial<DesktopPreferences>) => void;
  onOpenServers: () => void;
  onLogout: () => void;
  onBack: () => void;
  isLoggingOut: boolean;
}) {
  const [personal, dispatchPersonal] = useReducer(
    personalSettingsReducer,
    initialPersonalSettingsState,
  );
  const personalScopeRef = useRef(0);
  const saveInFlightRef = useRef(false);
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);

  const loadPersonalSettings = useCallback(async () => {
    const scope = personalScopeRef.current + 1;
    personalScopeRef.current = scope;
    dispatchPersonal({ type: "reload", scope });
    try {
      const value = await apiClient.getPersonalSettings();
      dispatchPersonal({
        type: "loaded",
        scope,
        prompt: value.personal_prompt ?? "",
        contextEnabled: value.context_enabled ?? true,
      });
    } catch (error) {
      dispatchPersonal({
        type: "failed",
        scope,
        message: error instanceof Error ? error.message : "读取服务端个人设置失败。",
      });
    }
  }, [apiClient]);

  useEffect(() => {
    void loadPersonalSettings();
    return () => {
      personalScopeRef.current += 1;
    };
  }, [loadPersonalSettings]);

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

  const handleSavePersonal = useCallback(async () => {
    if (!canSubmitPersonalSettings(personal) || saveInFlightRef.current) return;
    saveInFlightRef.current = true;
    const scope = personal.scope;
    dispatchPersonal({ type: "saveStarted", scope });
    try {
      await apiClient.updatePersonalSettings({
        personal_prompt: personal.prompt.trim() || null,
        context_enabled: personal.contextEnabled,
      });
      dispatchPersonal({ type: "saveSucceeded", scope, message: "个人设置已同步到服务端。" });
    } catch (error) {
      dispatchPersonal({
        type: "saveFailed",
        scope,
        message: error instanceof Error ? error.message : "同步个人设置失败。",
      });
    } finally {
      saveInFlightRef.current = false;
    }
  }, [apiClient, personal]);

  return (
    <div className="settings-page">
      <div className="settings-header">
        <IconButton ghost icon={<ArrowLeft size={16} />} label="返回对话" onClick={onBack} />
        <h1 className="settings-header-title">设置与偏好</h1>
        <div style={{ width: 32 }} />
      </div>

      <div className="settings-scroll">
        <div className="settings-container">
          <section className="settings-section">
            <h2 className="settings-section-title">外观与 Ink &amp; Mist 品牌主题</h2>
            <SegmentedControl<ThemeMode>
              ariaLabel="主题模式"
              onChange={(mode) => onUpdatePreferences({ themeMode: mode })}
              options={[
                { value: "system", label: "跟随系统" },
                { value: "light", label: "浅色" },
                { value: "dark", label: "深色" },
              ]}
              value={preferences.themeMode}
            />
            <SwitchRow
              onValueChange={(next) => onUpdatePreferences({ syncServerBrand: next })}
              subtitle="自动读取 /api/settings/branding 并同步主信号色"
              title="同步服务端品牌色"
              value={preferences.syncServerBrand}
            />
          </section>

          <section className="settings-section">
            <h2 className="settings-section-title">服务端个人设置同步</h2>
            {personal.status === "loading" ? (
              <SurfaceCard>
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, padding: "24px 0" }}>
                  <Loader2 className="spin" color="var(--primary)" size={20} />
                  <span style={{ fontSize: 12, color: "var(--tertiary-fg)" }}>
                    正在读取服务端个人设置…
                  </span>
                </div>
              </SurfaceCard>
            ) : personal.status === "error" ? (
              <SurfaceCard>
                <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                  <span role="alert" style={{ fontSize: 13, fontWeight: 700, color: "var(--danger)" }}>
                    读取服务端个人设置失败
                  </span>
                  <span style={{ fontSize: 12, color: "var(--tertiary-fg)" }}>
                    {personal.error ?? "请检查网络与登录状态。"}
                  </span>
                  <span style={{ fontSize: 12, color: "var(--tertiary-fg)" }}>
                    为避免用默认值覆盖服务端设置，保存已禁用；重试成功后才可提交。
                  </span>
                  <div>
                    <Button
                      icon={<RefreshCw size={14} />}
                      label="重新读取"
                      onClick={() => void loadPersonalSettings()}
                      size="sm"
                      variant="secondary"
                    />
                  </div>
                </div>
              </SurfaceCard>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                <SwitchRow
                  disabled={personal.saving}
                  onValueChange={(next) =>
                    dispatchPersonal({ type: "setContextEnabled", value: next })
                  }
                  subtitle="允许对话携带个人上下文记忆"
                  title="上下文记忆 (Context Enabled)"
                  value={personal.contextEnabled}
                />
                <SurfaceCard>
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <label className="field-label" htmlFor="personal-prompt-input">
                      个人默认提示词 (Personal Prompt)
                    </label>
                    <textarea
                      className="settings-textarea"
                      disabled={personal.saving}
                      id="personal-prompt-input"
                      onChange={(e) =>
                        dispatchPersonal({ type: "editPrompt", value: e.target.value })
                      }
                      placeholder="输入你希望全局生效的个人偏好提示词…"
                      value={personal.prompt}
                    />
                    <Button
                      disabled={!canSubmitPersonalSettings(personal)}
                      icon={<UploadCloud size={14} />}
                      label="保存并同步到服务端"
                      loading={personal.saving}
                      onClick={() => void handleSavePersonal()}
                      variant="soft"
                    />
                    {personal.feedback ? (
                      <span role="status" style={{ fontSize: 12, fontWeight: 600, color: "var(--signal-text)" }}>
                        {personal.feedback}
                      </span>
                    ) : null}
                    {personal.error ? (
                      <span role="alert" style={{ fontSize: 12, fontWeight: 600, color: "var(--danger)" }}>
                        {personal.error}
                      </span>
                    ) : null}
                  </div>
                </SurfaceCard>
              </div>
            )}
          </section>

          <section className="settings-section">
            <h2 className="settings-section-title">桌面交互与对话默认设置</h2>
            <div className="field-group">
              <span className="field-label">发送消息快捷键</span>
              <SegmentedControl<SendKeyMode>
                ariaLabel="发送快捷键"
                onChange={(mode) => onUpdatePreferences({ sendKeyMode: mode })}
                options={[
                  { value: "enter", label: "Enter 发送（Shift+Enter 换行）" },
                  { value: "ctrl_enter", label: "Ctrl/Cmd + Enter 发送" },
                ]}
                value={preferences.sendKeyMode}
              />
            </div>

            <SwitchRow
              onValueChange={(next) => onUpdatePreferences({ desktopNotifications: next })}
              subtitle="当窗口处于后台时，回答生成完成后发送系统通知"
              title="桌面完成通知"
              value={preferences.desktopNotifications}
            />
            <SwitchRow
              onValueChange={(next) => onUpdatePreferences({ defaultReasoningEnabled: next })}
              subtitle="新建对话时默认开启推理思维链"
              title="新对话默认深度思考"
              value={preferences.defaultReasoningEnabled}
            />
            <SwitchRow
              onValueChange={(next) => onUpdatePreferences({ defaultCotExpanded: next })}
              subtitle="关闭时（默认）流式思考与历史消息均折叠为单行摘要；开启后默认展开时间轴与思考正文"
              title="默认展开思维链"
              value={preferences.defaultCotExpanded}
            />
            <SwitchRow
              onValueChange={(next) => onUpdatePreferences({ defaultWebSearchEnabled: next })}
              subtitle="新建对话时默认启用内置联网搜索"
              title="新对话默认联网搜索"
              value={preferences.defaultWebSearchEnabled}
            />
          </section>

          <section className="settings-section">
            <h2 className="settings-section-title">服务器与账号</h2>
            <SurfaceCard>
              <div className="info-list">
                <div className="info-row">
                  <span className="info-label">当前账号</span>
                  <span className="info-value">{`${user.username} (${user.role})`}</span>
                </div>
                <div className="info-row">
                  <span className="info-label">当前服务器</span>
                  <span className="info-value">
                    {activeServer?.name || activeServer?.endpoint || "-"}
                  </span>
                </div>
                <div className="info-row">
                  <span className="info-label">服务端版本</span>
                  <span className="info-value num-mono">
                    {typeof appInfo?.version === "string" ? appInfo.version : "已连接"}
                  </span>
                </div>
                <div className="info-row">
                  <span className="info-label">客户端版本</span>
                  <span className="info-value num-mono">{desktopVersion}</span>
                </div>
              </div>
            </SurfaceCard>

            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <Button
                disabled={!activeServer?.endpoint}
                fullWidth
                icon={<ExternalLink size={15} />}
                label="在浏览器中打开管理后台"
                onClick={() => {
                  if (activeServer?.endpoint) {
                    void openExternalUrl(activeServer.endpoint);
                  }
                }}
                variant="secondary"
              />
              <Button
                fullWidth
                icon={<Server size={15} />}
                label="管理或切换服务器"
                onClick={onOpenServers}
                variant="secondary"
              />
              <Button
                disabled={isLoggingOut}
                fullWidth
                icon={<LogOut size={15} />}
                label="退出当前账号"
                loading={isLoggingOut}
                onClick={() => setLogoutConfirmOpen(true)}
                variant="danger"
              />
            </div>
          </section>
        </div>
      </div>

      <ConfirmModal
        confirmLabel="退出"
        destructive
        message="确定要退出当前账号吗？本地保存的登录凭证将被清除。"
        onCancel={() => setLogoutConfirmOpen(false)}
        onConfirm={() => {
          setLogoutConfirmOpen(false);
          onLogout();
        }}
        title="退出当前账号"
        visible={logoutConfirmOpen}
      />
    </div>
  );
}
