import {
  ExternalLink,
  Loader2,
  LogOut,
  MessageSquare,
  RefreshCw,
  Server,
  SlidersHorizontal,
  Sparkles,
  UploadCloud,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useReducer,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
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
  Badge,
  Button,
  ConfirmModal,
  IconButton,
  SegmentedControl,
  SwitchRow,
} from "./common/Primitives";
import { openExternalUrl } from "./common/native-helpers";
import { useModalInteraction } from "./common/useModalInteraction";

export {
  canSubmitPersonalSettings,
  initialPersonalSettingsState,
  personalSettingsReducer,
  type PersonalSettingsAction,
  type PersonalSettingsState,
  type PersonalSettingsStatus,
};

export type SettingsTabId = "general" | "personal" | "chat" | "account";

const SETTINGS_TABS: ReadonlyArray<{
  id: SettingsTabId;
  label: string;
  Icon: typeof SlidersHorizontal;
}> = [
  { id: "general", label: "外观与常规", Icon: SlidersHorizontal },
  { id: "personal", label: "个人偏好", Icon: Sparkles },
  { id: "chat", label: "对话默认", Icon: MessageSquare },
  { id: "account", label: "账号与服务器", Icon: Server },
];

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
  suspended = false,
  initialTab = "general",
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
  suspended?: boolean;
  initialTab?: SettingsTabId;
}) {
  const titleId = useId();
  const tabIdPrefix = useId();
  const tabRefs = useRef<Record<SettingsTabId, HTMLButtonElement | null>>({
    general: null,
    personal: null,
    chat: null,
    account: null,
  });

  const [activeTab, setActiveTab] = useState<SettingsTabId>(initialTab);
  const [personal, dispatchPersonal] = useReducer(
    personalSettingsReducer,
    initialPersonalSettingsState,
  );
  const personalScopeRef = useRef(0);
  const saveInFlightRef = useRef(false);
  const savedPersonalRef = useRef({ prompt: "", contextEnabled: true });
  const [appInfo, setAppInfo] = useState<AppInfo | null>(null);
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const [discardConfirmOpen, setDiscardConfirmOpen] = useState(false);
  const [horizontalTabs, setHorizontalTabs] = useState(() => window.innerWidth < 620);

  useEffect(() => {
    const update = () => setHorizontalTabs(window.innerWidth < 620);
    window.addEventListener("resize", update);
    return () => window.removeEventListener("resize", update);
  }, []);

  const loadPersonalSettings = useCallback(async () => {
    const scope = personalScopeRef.current + 1;
    personalScopeRef.current = scope;
    dispatchPersonal({ type: "reload", scope });
    try {
      const value = await apiClient.getPersonalSettings();
      const prompt = value.personal_prompt ?? "";
      const contextEnabled = value.context_enabled ?? true;
      if (personalScopeRef.current === scope) {
        savedPersonalRef.current = { prompt: prompt.trim(), contextEnabled };
      }
      dispatchPersonal({
        type: "loaded",
        scope,
        prompt,
        contextEnabled,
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

  const modalBlocked = logoutConfirmOpen || discardConfirmOpen || suspended;
  const handleClose = () => {
    if (modalBlocked || saveInFlightRef.current) return;
    const saved = savedPersonalRef.current;
    if (personal.status === "ready" && (
      personal.prompt.trim() !== saved.prompt || personal.contextEnabled !== saved.contextEnabled
    )) {
      setDiscardConfirmOpen(true);
    } else {
      onBack();
    }
  };
  const modalRef = useModalInteraction(true, handleClose);

  useLayoutEffect(() => {
    modalRef.current?.toggleAttribute("inert", modalBlocked);
  }, [modalBlocked, modalRef]);

  const handleSavePersonal = useCallback(async () => {
    if (!canSubmitPersonalSettings(personal) || saveInFlightRef.current) return;
    saveInFlightRef.current = true;
    const scope = personal.scope;
    const prompt = personal.prompt.trim();
    const { contextEnabled } = personal;
    dispatchPersonal({ type: "saveStarted", scope });
    try {
      await apiClient.updatePersonalSettings({
        personal_prompt: prompt || null,
        context_enabled: contextEnabled,
      });
      if (personalScopeRef.current === scope) {
        savedPersonalRef.current = { prompt, contextEnabled };
      }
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

  const handleBackdropMouseDown = (event: ReactMouseEvent<HTMLDivElement>) => {
    if (modalBlocked) return;
    if (event.target === event.currentTarget) {
      event.preventDefault();
      handleClose();
    }
  };

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>, index: number) => {
    let nextIndex: number | null = null;
    if (event.key === (horizontalTabs ? "ArrowRight" : "ArrowDown")) {
      nextIndex = (index + 1) % SETTINGS_TABS.length;
    } else if (event.key === (horizontalTabs ? "ArrowLeft" : "ArrowUp")) {
      nextIndex = (index - 1 + SETTINGS_TABS.length) % SETTINGS_TABS.length;
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = SETTINGS_TABS.length - 1;
    }
    if (nextIndex === null) return;
    event.preventDefault();
    const targetTab = SETTINGS_TABS[nextIndex];
    if (!targetTab) return;
    setActiveTab(targetTab.id);
    tabRefs.current[targetTab.id]?.focus();
  };

  const activeTabMeta =
    SETTINGS_TABS.find((tab) => tab.id === activeTab) ?? SETTINGS_TABS[0];
  const userInitial = (user.username.trim()[0] ?? "U").toUpperCase();
  const isAdmin = user.role === "ADMIN";
  const serverDisplayName = activeServer?.name || activeServer?.endpoint || "未连接服务器";

  return (
    <>
      <div className="settings-modal-backdrop" onMouseDown={handleBackdropMouseDown}>
        <div
          ref={modalRef}
          aria-labelledby={titleId}
          aria-modal="true"
          className="settings-modal"
          role="dialog"
          tabIndex={-1}
        >
          <aside className="settings-nav-rail">
            <h2 className="settings-modal-title" id={titleId}>
              设置与偏好
            </h2>
            <div
              aria-label="设置分类"
              aria-orientation={horizontalTabs ? "horizontal" : "vertical"}
              className="settings-nav-list"
              role="tablist"
            >
              {SETTINGS_TABS.map((tab, index) => {
                const selected = tab.id === activeTab;
                const TabIcon = tab.Icon;
                return (
                  <button
                    key={tab.id}
                    ref={(node) => {
                      tabRefs.current[tab.id] = node;
                    }}
                    aria-controls={`${tabIdPrefix}-panel-${tab.id}`}
                    aria-selected={selected}
                    className="settings-nav-item"
                    data-modal-initial-focus={selected ? "" : undefined}
                    id={`${tabIdPrefix}-tab-${tab.id}`}
                    onClick={() => setActiveTab(tab.id)}
                    onKeyDown={(event) => handleTabKeyDown(event, index)}
                    role="tab"
                    tabIndex={selected ? 0 : -1}
                    type="button"
                  >
                    <TabIcon size={15} style={{ flexShrink: 0 }} />
                    <span>{tab.label}</span>
                  </button>
                );
              })}
            </div>
            <div className="settings-nav-footer num-mono">{`v${desktopVersion}`}</div>
          </aside>

          <div className="settings-content-pane">
            <div className="settings-pane-header">
              <h3 className="settings-pane-title">{activeTabMeta.label}</h3>
              <IconButton
                className="settings-close-btn"
                disabled={personal.saving}
                ghost
                icon={<X size={16} />}
                label="关闭设置"
                onClick={handleClose}
              />
            </div>

            <div
              aria-labelledby={`${tabIdPrefix}-tab-${activeTab}`}
              className="settings-pane-body"
              id={`${tabIdPrefix}-panel-${activeTab}`}
              role="tabpanel"
            >
              {activeTab === "general" ? (
                <>
                  <section className="settings-section">
                    <h4 className="settings-section-title">外观与主题</h4>
                    <div className="settings-group">
                      <div className="settings-control-row">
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
                      </div>
                      <SwitchRow
                        onValueChange={(next) => onUpdatePreferences({ syncServerBrand: next })}
                        subtitle="浅色同步主色与纸面配色，深色仅同步主信号色"
                        title="同步服务端品牌色"
                        value={preferences.syncServerBrand}
                      />
                    </div>
                  </section>

                  <section className="settings-section">
                    <h4 className="settings-section-title">桌面交互</h4>
                    <div className="settings-group">
                      <div className="settings-control-row">
                        <div className="settings-control-header">
                          <span className="settings-control-label">发送消息快捷键</span>
                          <span className="settings-control-hint">
                            {preferences.sendKeyMode === "enter"
                              ? "Shift+Enter 换行"
                              : "Enter 换行"}
                          </span>
                        </div>
                        <SegmentedControl<SendKeyMode>
                          ariaLabel="发送快捷键"
                          onChange={(mode) => onUpdatePreferences({ sendKeyMode: mode })}
                          options={[
                            { value: "enter", label: "Enter 发送" },
                            { value: "ctrl_enter", label: "Ctrl/Cmd + Enter" },
                          ]}
                          value={preferences.sendKeyMode}
                        />
                      </div>
                      <SwitchRow
                        onValueChange={(next) =>
                          onUpdatePreferences({ desktopNotifications: next })
                        }
                        subtitle="窗口处于后台时，回答完成后发送系统通知"
                        title="桌面完成通知"
                        value={preferences.desktopNotifications}
                      />
                      <SwitchRow
                        onValueChange={(next) => onUpdatePreferences({ closeToTray: next })}
                        subtitle="点击关闭按钮时隐藏到系统托盘（macOS 为菜单栏），右键托盘图标可彻底退出"
                        title="关闭窗口时最小化到托盘"
                        value={preferences.closeToTray}
                      />
                    </div>
                  </section>
                </>
              ) : null}

              {activeTab === "personal" ? (
                personal.status === "loading" ? (
                  <div className="settings-group">
                    <div className="settings-state-box">
                      <Loader2 className="spin" color="var(--primary)" size={20} />
                      <span className="settings-state-desc">正在读取服务端个人设置…</span>
                    </div>
                  </div>
                ) : personal.status === "error" ? (
                  <div className="settings-group">
                    <div className="settings-error-box">
                      <span className="settings-error-title" role="alert">
                        读取服务端个人设置失败
                      </span>
                      <span className="settings-state-desc">
                        {personal.error ?? "请检查网络与登录状态。"}
                      </span>
                      <span className="settings-state-desc">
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
                  </div>
                ) : (
                  <>
                    <div className="settings-group">
                      <SwitchRow
                        disabled={personal.saving}
                        onValueChange={(next) =>
                          dispatchPersonal({ type: "setContextEnabled", value: next })
                        }
                        subtitle="发送消息时携带当前会话的历史记录"
                        title="会话上下文"
                        value={personal.contextEnabled}
                      />
                      <div className="settings-prompt-block">
                        <div className="settings-control-header">
                          <label className="settings-control-label" htmlFor="personal-prompt-input">
                            个人默认提示词 (Personal Prompt)
                          </label>
                          <Badge label="服务端同步" tone="signal" />
                        </div>
                        <textarea
                          className="settings-textarea"
                          disabled={personal.saving}
                          id="personal-prompt-input"
                          onChange={(event) =>
                            dispatchPersonal({ type: "editPrompt", value: event.target.value })
                          }
                          placeholder="输入你希望全局生效的个人偏好提示词…"
                          value={personal.prompt}
                        />
                      </div>
                    </div>

                    <div className="settings-personal-footer">
                      <div className="settings-personal-status">
                        {personal.feedback ? (
                          <span className="settings-status-text--ok" role="status">
                            {personal.feedback}
                          </span>
                        ) : personal.error ? (
                          <span className="settings-status-text--error" role="alert">
                            {personal.error}
                          </span>
                        ) : (
                          <span className="settings-status-text--muted">
                            修改后点击右侧按钮同步到当前服务器
                          </span>
                        )}
                      </div>
                      <Button
                        disabled={!canSubmitPersonalSettings(personal)}
                        icon={<UploadCloud size={14} />}
                        label="保存并同步到服务端"
                        loading={personal.saving}
                        onClick={() => void handleSavePersonal()}
                        size="sm"
                        variant="primary"
                      />
                    </div>
                  </>
                )
              ) : null}

              {activeTab === "chat" ? (
                <section className="settings-section">
                  <h4 className="settings-section-title">新对话默认能力</h4>
                  <div className="settings-group">
                    <SwitchRow
                      onValueChange={(next) =>
                        onUpdatePreferences({ defaultReasoningEnabled: next })
                      }
                      subtitle="新建对话时默认开启推理思维链"
                      title="新对话默认深度思考"
                      value={preferences.defaultReasoningEnabled}
                    />
                    <SwitchRow
                      onValueChange={(next) => onUpdatePreferences({ defaultCotExpanded: next })}
                      subtitle="关闭时折叠为单行摘要；开启后默认展开时间轴与正文"
                      title="默认展开思维链"
                      value={preferences.defaultCotExpanded}
                    />
                    <SwitchRow
                      onValueChange={(next) =>
                        onUpdatePreferences({ defaultWebSearchEnabled: next })
                      }
                      subtitle="新建对话时默认启用内置联网搜索"
                      title="新对话默认联网搜索"
                      value={preferences.defaultWebSearchEnabled}
                    />
                  </div>
                  <p className="settings-footnote">
                    以上选项仅影响新建对话的默认状态，可在输入框下方按会话随时切换。
                  </p>
                </section>
              ) : null}

              {activeTab === "account" ? (
                <>
                  <div className="settings-identity-card">
                    <div aria-hidden="true" className="settings-identity-avatar">
                      {userInitial}
                    </div>
                    <div className="settings-identity-info">
                      <div className="settings-identity-top">
                        <span className="settings-identity-name">{user.username}</span>
                        <Badge
                          label={isAdmin ? "管理员" : "成员"}
                          tone={isAdmin ? "signal" : "neutral"}
                        />
                      </div>
                      <div className="settings-identity-server">
                        <span className="status-dot" />
                        <span className="settings-identity-server-name">{serverDisplayName}</span>
                      </div>
                    </div>
                  </div>

                  <div className="settings-group">
                    <div className="settings-meta-row">
                      <span className="settings-meta-label">服务器地址</span>
                      <span
                        className="settings-meta-value num-mono"
                        title={activeServer?.endpoint ?? undefined}
                      >
                        {activeServer?.endpoint || "-"}
                      </span>
                    </div>
                    <div className="settings-meta-row">
                      <span className="settings-meta-label">服务端版本</span>
                      <span className="settings-meta-value num-mono">
                        {appInfo?.version || "未提供"}
                      </span>
                    </div>
                    <div className="settings-meta-row">
                      <span className="settings-meta-label">客户端版本</span>
                      <span className="settings-meta-value num-mono">{desktopVersion}</span>
                    </div>
                  </div>

                  <div className="settings-account-actions">
                    <Button
                      fullWidth
                      icon={<Server size={14} />}
                      label="管理或切换服务器"
                      onClick={onOpenServers}
                      size="sm"
                      variant="secondary"
                    />
                    <Button
                      disabled={!activeServer?.endpoint}
                      fullWidth
                      icon={<ExternalLink size={14} />}
                      label="在浏览器中打开管理后台"
                      onClick={() => {
                        if (activeServer?.endpoint) {
                          void openExternalUrl(activeServer.endpoint);
                        }
                      }}
                      size="sm"
                      variant="secondary"
                    />
                  </div>

                  <div className="settings-danger-zone">
                    <span className="settings-danger-hint">退出后将清除本设备保存的登录凭证</span>
                    <Button
                      disabled={isLoggingOut}
                      icon={<LogOut size={14} />}
                      label="退出当前账号"
                      loading={isLoggingOut}
                      onClick={() => setLogoutConfirmOpen(true)}
                      size="sm"
                      variant="danger"
                    />
                  </div>
                </>
              ) : null}
            </div>
          </div>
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
      <ConfirmModal
        confirmLabel="放弃更改"
        destructive
        message="个人偏好尚未同步到服务器。关闭设置将丢弃这些更改。"
        onCancel={() => setDiscardConfirmOpen(false)}
        onConfirm={() => {
          setDiscardConfirmOpen(false);
          onBack();
        }}
        title="放弃未保存的个人偏好？"
        visible={discardConfirmOpen}
      />
    </>
  );
}
