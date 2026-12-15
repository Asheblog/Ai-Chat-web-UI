import { AlertCircle, Loader2, Plus, RefreshCw, Settings, X } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type {
  ChatSession,
  ClientUpdateInfo,
  DesktopPreferences,
  DesktopSystemSettings,
  DesktopUser,
  ModelItem,
  ServerProfile,
} from "../../shared/types";
import type { DesktopApiClient } from "../api/desktop-api-client";
import { formatWelcomeTitle, resolveBrandName } from "../domain/branding";
import { isDefaultSessionTitle } from "../domain/chat-message-utils";
import { loadAllSessions } from "../domain/workspace-session-loader";
import { ChatView } from "./ChatView";
import { SessionSidebar } from "./SessionSidebar";
import { SettingsView } from "./SettingsView";
import { Button } from "./common/Primitives";

export function WorkspaceView({
  apiClient,
  user,
  activeServer,
  desktopVersion = "1.0.0",
  preferences,
  isLoggingOut,
  sidebarOpen,
  onSetSidebarOpen,
  settingsOpen,
  onSetSettingsOpen,
  serverManagerOpen = false,
  onUpdatePreferences,
  onOpenServers,
  onLogout,
  onUserUpdated,
  onBrandingChanged,
  availableUpdate = null,
  isCheckingUpdate = false,
  onCheckForUpdates,
  onOpenUpdateModal,
  updateModalOpen = false,
}: {
  apiClient: DesktopApiClient;
  user: DesktopUser;
  activeServer: ServerProfile | null;
  desktopVersion?: string;
  preferences: DesktopPreferences;
  isLoggingOut: boolean;
  sidebarOpen: boolean;
  onSetSidebarOpen: (open: boolean) => void;
  settingsOpen: boolean;
  onSetSettingsOpen: (open: boolean) => void;
  serverManagerOpen?: boolean;
  onUpdatePreferences: (patch: Partial<DesktopPreferences>) => void;
  onOpenServers: () => void;
  onLogout: () => void;
  onUserUpdated?: (user: DesktopUser) => void;
  onBrandingChanged?: () => void;
  availableUpdate?: ClientUpdateInfo | null;
  isCheckingUpdate?: boolean;
  onCheckForUpdates?: () => void;
  onOpenUpdateModal?: () => void;
  updateModalOpen?: boolean;
}) {
  const brandName = resolveBrandName(activeServer?.brandText);
  const [windowWidth, setWindowWidth] = useState(
    typeof window !== "undefined" ? window.innerWidth : 1200,
  );
  const isWide = windowWidth >= 768;

  const [sessions, setSessions] = useState<ChatSession[]>([]);
  const [models, setModels] = useState<ModelItem[]>([]);
  const [systemSettings, setSystemSettings] = useState<DesktopSystemSettings | null>(null);
  const [activeSessionId, setActiveSessionId] = useState<number | null>(null);
  const [streamingSessionIds, setStreamingSessionIds] = useState<Record<number, boolean>>({});
  const [clearSignals, setClearSignals] = useState<Record<number, number>>({});
  const [refreshSignal, setRefreshSignal] = useState(0);
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshingSessions, setIsRefreshingSessions] = useState(false);
  const [isCreating, setIsCreating] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<"load" | "action">("action");

  const creatingRef = useRef(false);
  const sessionsRequestRef = useRef(0);
  const refreshSessionsInFlightRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const sidebarShellRef = useRef<HTMLDivElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const activeClientRef = useRef(apiClient);
  activeClientRef.current = apiClient;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const handleResize = () => setWindowWidth(window.innerWidth);
    window.addEventListener("resize", handleResize);
    return () => window.removeEventListener("resize", handleResize);
  }, []);

  // 设置以覆盖层呈现：对话视图保持挂载，生成中打开设置不会触发 ChatView 卸载取消。
  // 被覆盖的侧栏与对话区设为 inert，键盘与辅助技术不会落入不可见内容。
  useLayoutEffect(() => {
    const blocked = settingsOpen || serverManagerOpen;
    stageRef.current?.toggleAttribute("inert", blocked);
    sidebarShellRef.current?.toggleAttribute("inert", blocked);
  }, [isWide, serverManagerOpen, settingsOpen, sidebarOpen]);

  const showError = useCallback((message: string, kind: "load" | "action" = "action") => {
    setErrorMessage(message);
    setErrorKind(kind);
  }, []);

  const loadWorkspace = useCallback(async () => {
    const sessionsRequestId = ++sessionsRequestRef.current;
    setIsLoading(true);
    setErrorMessage(null);
    setErrorKind("load");

    const [sessionRes, modelRes, settingsRes] = await Promise.allSettled([
      loadAllSessions(apiClient),
      apiClient.getModels(),
      apiClient.getSystemSettings(),
    ]);

    const problems: string[] = [];
    const isLatest = sessionsRequestId === sessionsRequestRef.current;

    if (sessionRes.status === "fulfilled") {
      if (isLatest) {
        const list = sessionRes.value.sessions;
        setSessions(list);
        setActiveSessionId((prev) => {
          if (prev && list.some((s) => s.id === prev)) return prev;
          return list[0]?.id ?? null;
        });
        if (sessionRes.value.incomplete) {
          problems.push("会话列表仅加载了部分内容，可点击刷新重试。");
        }
      }
    } else if (isLatest) {
      problems.push(
        sessionRes.reason instanceof Error
          ? `会话列表加载失败：${sessionRes.reason.message}`
          : "会话列表加载失败，请重试。",
      );
    }

    if (modelRes.status === "fulfilled") {
      setModels(modelRes.value ?? []);
    } else {
      problems.push(
        modelRes.reason instanceof Error
          ? `模型列表加载失败：${modelRes.reason.message}`
          : "模型列表加载失败。",
      );
    }

    if (settingsRes.status === "fulfilled") {
      setSystemSettings(settingsRes.value);
    } else {
      setSystemSettings(null);
      problems.push("无法读取服务器工具设置，联网与 Python 开关状态未知。");
    }

    if (problems.length > 0) {
      showError(problems.join(" "), "load");
    }
    setIsLoading(false);
  }, [apiClient, showError]);

  const refreshSessions = useCallback(async () => {
    if (isLoading || refreshSessionsInFlightRef.current) return;

    refreshSessionsInFlightRef.current = true;
    setIsRefreshingSessions(true);
    setErrorMessage(null);
    const requestId = ++sessionsRequestRef.current;

    try {
      const result = await loadAllSessions(apiClient);
      if (requestId !== sessionsRequestRef.current) return;

      if (result.incomplete) {
        showError("会话列表仅加载了部分内容，已保留当前列表，可再次刷新重试。", "load");
        return;
      }

      setSessions(result.sessions);
      setActiveSessionId((prev) => {
        if (prev && result.sessions.some((s) => s.id === prev)) return prev;
        return result.sessions[0]?.id ?? null;
      });
    } catch (error) {
      if (requestId !== sessionsRequestRef.current) return;
      showError(
        error instanceof Error ? error.message : "刷新会话列表失败，请重试。",
        "load",
      );
    } finally {
      refreshSessionsInFlightRef.current = false;
      setIsRefreshingSessions(false);
    }
  }, [apiClient, isLoading, showError]);

  useEffect(() => {
    void loadWorkspace();
  }, [loadWorkspace]);

  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;

  const handleStreamingChange = useCallback((sessionId: number, streaming: boolean) => {
    setStreamingSessionIds((prev) => {
      if (Boolean(prev[sessionId]) === streaming) return prev;
      if (!streaming) {
        const next = { ...prev };
        delete next[sessionId];
        return next;
      }
      return { ...prev, [sessionId]: true };
    });
  }, []);

  const handleCreateSession = useCallback(
    async (preferredModel?: ModelItem) => {
      if (creatingRef.current) return;

      if (!preferredModel) {
        const existingEmpty = sessions.find(
          (s) =>
            isDefaultSessionTitle(s.title) &&
            (s._count?.messages ?? 0) === 0 &&
            !s.lastMessageAt &&
            !s.lastMessagePreview &&
            !streamingSessionIds[s.id],
        );
        if (existingEmpty) {
          setActiveSessionId(existingEmpty.id);
          onSetSettingsOpen(false);
          if (!isWide) onSetSidebarOpen(false);
          return;
        }
      }

      creatingRef.current = true;
      setIsCreating(true);
      setErrorMessage(null);

      try {
        let availableModels = models;
        if (!preferredModel && availableModels.length === 0) {
          try {
            availableModels = await apiClient.getModels();
            setModels(availableModels);
          } catch {
            availableModels = [];
          }
        }

        const usableModels = availableModels.filter(
          (m) => m.modelType !== "embedding" && m.accessDecision !== "deny",
        );
        const preferredFromUser = user.preferredModel
          ? usableModels.find((m) => {
              if (
                user.preferredModel?.connectionId != null &&
                user.preferredModel?.rawId
              ) {
                return (
                  m.connectionId === user.preferredModel.connectionId &&
                  m.rawId === user.preferredModel.rawId
                );
              }
              if (user.preferredModel?.modelId && m.id === user.preferredModel.modelId) {
                return true;
              }
              if (user.preferredModel?.rawId && m.rawId === user.preferredModel.rawId) {
                return true;
              }
              return false;
            })
          : undefined;

        const targetModel = preferredModel ?? preferredFromUser ?? usableModels[0];
        if (!targetModel) {
          showError("暂时无法读取可用对话模型，请稍后重试或检查服务端模型配置。");
          return;
        }

        const created = await apiClient.createSession({
          modelId: targetModel.id,
          title: "新的对话",
          rawId: targetModel.rawId,
          connectionId: targetModel.connectionId ?? undefined,
          reasoningEnabled: preferences.defaultReasoningEnabled,
          reasoningEffort:
            preferences.defaultReasoningEffort !== "unset"
              ? preferences.defaultReasoningEffort
              : undefined,
        });
        setSessions((prev) => [created, ...prev.filter((item) => item.id !== created.id)]);
        setActiveSessionId(created.id);
        onSetSettingsOpen(false);
        if (!isWide) onSetSidebarOpen(false);
      } catch (error) {
        showError(error instanceof Error ? error.message : "创建会话失败。");
      } finally {
        creatingRef.current = false;
        setIsCreating(false);
      }
    },
    [
      apiClient,
      isWide,
      models,
      onSetSettingsOpen,
      onSetSidebarOpen,
      preferences.defaultReasoningEffort,
      preferences.defaultReasoningEnabled,
      sessions,
      showError,
      streamingSessionIds,
      user.preferredModel,
    ],
  );

  useEffect(() => {
    const unsubscribe = window.aichatDesktop?.window?.onCommand?.((cmd) => {
      if (settingsOpen || serverManagerOpen) return;
      if (cmd === "new-chat") {
        void handleCreateSession();
      } else if (cmd === "open-settings") {
        onSetSettingsOpen(true);
      } else if (cmd === "manage-servers") {
        onOpenServers();
      } else if (cmd === "toggle-sidebar") {
        onSetSidebarOpen(!sidebarOpen);
      } else if (cmd === "focus-search") {
        onSetSidebarOpen(true);
        window.requestAnimationFrame(() => {
          searchInputRef.current?.focus();
          searchInputRef.current?.select();
        });
      } else if (cmd === "refresh") {
        apiClient.clearCache();
        void refreshSessions();
        setRefreshSignal((v) => v + 1);
      }
    });
    return () => {
      unsubscribe?.();
    };
  }, [
    apiClient,
    handleCreateSession,
    onOpenServers,
    onSetSettingsOpen,
    onSetSidebarOpen,
    refreshSessions,
    serverManagerOpen,
    settingsOpen,
    sidebarOpen,
  ]);

  const handleSelectModel = useCallback(
    async (model: ModelItem) => {
      if (!activeSession) {
        await handleCreateSession(model);
        return;
      }
      if (streamingSessionIds[activeSession.id]) {
        showError("回复生成中，请先停止生成后再切换模型。");
        return;
      }
      try {
        const updated = await apiClient.switchSessionModel(activeSession.id, {
          modelId: model.id,
          rawId: model.rawId,
          connectionId: model.connectionId ?? undefined,
        });
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? { ...item, ...updated } : item)),
        );
      } catch (error) {
        showError(error instanceof Error ? error.message : "切换模型失败。");
      }
    },
    [activeSession, apiClient, handleCreateSession, showError, streamingSessionIds],
  );

  const handleTogglePin = useCallback(
    async (session: ChatSession) => {
      try {
        const updated = await apiClient.updateSession(session.id, {
          pinned: !session.pinnedAt,
        });
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? { ...item, ...updated } : item)),
        );
      } catch (error) {
        showError(error instanceof Error ? error.message : "更新置顶状态失败。");
      }
    },
    [apiClient, showError],
  );

  const handleRenameSession = useCallback(
    async (session: ChatSession, newTitle: string) => {
      try {
        const updated = await apiClient.updateSession(session.id, { title: newTitle });
        setSessions((prev) =>
          prev.map((item) => (item.id === updated.id ? { ...item, ...updated } : item)),
        );
      } catch (error) {
        const message = error instanceof Error ? error.message : "重命名会话失败。";
        showError(message);
        throw error instanceof Error ? error : new Error(message);
      }
    },
    [apiClient, showError],
  );

  const handleClearMessages = useCallback(
    async (session: ChatSession) => {
      try {
        await apiClient.clearSessionMessages(session.id);
        setSessions((prev) =>
          prev.map((item) =>
            item.id === session.id
              ? {
                  ...item,
                  _count: { messages: 0 },
                  lastMessagePreview: null,
                  lastMessageAt: null,
                }
              : item,
          ),
        );
        setClearSignals((prev) => ({
          ...prev,
          [session.id]: (prev[session.id] ?? 0) + 1,
        }));
      } catch (error) {
        showError(error instanceof Error ? error.message : "清空消息失败。");
      }
    },
    [apiClient, showError],
  );

  const handleDeleteSession = useCallback(
    async (session: ChatSession) => {
      try {
        await apiClient.deleteSession(session.id);
        setSessions((prev) => {
          const next = prev.filter((item) => item.id !== session.id);
          if (activeSessionId === session.id) {
            setActiveSessionId(next[0]?.id ?? null);
          }
          return next;
        });
      } catch (error) {
        showError(error instanceof Error ? error.message : "删除会话失败。");
      }
    },
    [activeSessionId, apiClient, showError],
  );

  const sidebarContent = (
    <SessionSidebar
      activeServer={activeServer}
      activeSessionId={activeSessionId}
      errorMessage={errorMessage}
      isRefreshingSessions={isRefreshingSessions}
      onClearMessages={handleClearMessages}
      onClose={isWide ? undefined : () => onSetSidebarOpen(false)}
      onDeleteSession={handleDeleteSession}
      onDismissError={() => setErrorMessage(null)}
      onNewChat={() => void handleCreateSession()}
      onOpenServers={() => {
        if (!isWide) onSetSidebarOpen(false);
        onOpenServers();
      }}
      onOpenSettings={() => {
        if (!isWide) onSetSidebarOpen(false);
        onSetSettingsOpen(true);
      }}
      onRefreshSessions={() => void refreshSessions()}
      onRenameSession={handleRenameSession}
      onRetryError={errorKind === "load" && !activeSession ? () => void loadWorkspace() : undefined}
      onSelectSession={(s) => {
        setActiveSessionId(s.id);
        onSetSettingsOpen(false);
        if (!isWide) onSetSidebarOpen(false);
      }}
      onTogglePin={(s) => void handleTogglePin(s)}
      searchInputRef={searchInputRef}
      sessions={sessions}
      user={user}
    />
  );

  // 关闭设置后刷新模型与系统设置：设置页可能改过模型连接 / 工具开关，
  // 聊天区必须拿到新值；同时清掉只读缓存，避免沿用旧数据。
  const handleCloseSettings = useCallback(() => {
    onSetSettingsOpen(false);
    const client = apiClient;
    client.clearCache();
    void Promise.allSettled([client.getModels(), client.getSystemSettings()]).then(
      ([modelRes, settingsRes]) => {
        if (!mountedRef.current || activeClientRef.current !== client) return;
        if (modelRes.status === "fulfilled") {
          setModels(modelRes.value ?? []);
        }
        if (settingsRes.status === "fulfilled") {
          setSystemSettings(settingsRes.value);
        }
      },
    );
  }, [apiClient, onSetSettingsOpen]);

  return (
    <div className="workspace-root">
      {isWide && sidebarOpen ? (
        <div className="sidebar-shell" ref={sidebarShellRef}>
          {sidebarContent}
        </div>
      ) : null}

      <div className="workspace-stage" ref={stageRef}>
        {errorMessage && (!isWide || !sidebarOpen) ? (
          <div className="workspace-error-bar" role="alert">
            <AlertCircle size={15} style={{ flexShrink: 0 }} />
            <span className="workspace-error-text">{errorMessage}</span>
            {errorKind === "load" && !activeSession ? (
              <button
                aria-label="重新加载工作区"
                className="icon-btn icon-btn--ghost"
                onClick={() => void loadWorkspace()}
                style={{ width: 24, height: 24, color: "var(--danger)" }}
                type="button"
              >
                <RefreshCw size={13} />
              </button>
            ) : null}
            <button
              aria-label="关闭错误提示"
              className="icon-btn icon-btn--ghost"
              onClick={() => setErrorMessage(null)}
              style={{ width: 24, height: 24, color: "var(--danger)" }}
              type="button"
            >
              <X size={13} />
            </button>
          </div>
        ) : null}

        {isLoading ? (
          <div className="centered-state">
            <Loader2 className="spin" color="var(--primary)" size={24} />
            <p className="centered-state-desc">正在同步会话与模型列表…</p>
          </div>
        ) : activeSession ? (
          <ChatView
            key={activeSession.id}
            apiClient={apiClient}
            brandName={brandName}
            clearSignal={clearSignals[activeSession.id] ?? 0}
            isAdmin={user.role === "ADMIN"}
            models={models}
            onNewChat={() => void handleCreateSession()}
            onSelectModel={handleSelectModel}
            onSessionUpdated={(updated) =>
              setSessions((prev) =>
                prev.map((item) => (item.id === updated.id ? { ...item, ...updated } : item)),
              )
            }
            onStreamingChange={handleStreamingChange}
            onUpdatePreferences={onUpdatePreferences}
            preferences={preferences}
            refreshSignal={refreshSignal}
            session={activeSession}
            systemSettings={systemSettings}
          />
        ) : (
          <div className="welcome-stage">
            <div className="welcome-card">
              <h2 className="welcome-title">{formatWelcomeTitle(activeServer?.brandText)}</h2>
              <p className="welcome-sub">
                当前还没有历史会话，点击下方按钮立即开启第一轮对话。
              </p>
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
                <Button
                  disabled={isCreating}
                  icon={<Plus size={15} />}
                  label="新建对话"
                  loading={isCreating}
                  onClick={() => void handleCreateSession()}
                />
                <Button
                  icon={<Settings size={15} />}
                  label="打开设置"
                  onClick={() => onSetSettingsOpen(true)}
                  variant="secondary"
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {!isWide && sidebarOpen && !settingsOpen ? (
        <div
          className="sidebar-drawer-backdrop"
          onMouseDown={(event) => {
            if (event.target === event.currentTarget) {
              onSetSidebarOpen(false);
            }
          }}
        >
          <div className="sidebar-drawer-panel">{sidebarContent}</div>
        </div>
      ) : null}

      {settingsOpen ? (
        <SettingsView
          activeServer={activeServer}
          apiClient={apiClient}
          availableUpdate={availableUpdate}
          desktopVersion={desktopVersion}
          isCheckingUpdate={isCheckingUpdate}
          isLoggingOut={isLoggingOut}
          onBack={handleCloseSettings}
          onBrandingChanged={onBrandingChanged}
          onCheckForUpdates={onCheckForUpdates}
          onLogout={onLogout}
          onOpenServers={onOpenServers}
          onOpenUpdateModal={onOpenUpdateModal}
          onUpdatePreferences={onUpdatePreferences}
          onUserUpdated={onUserUpdated}
          preferences={preferences}
          suspended={serverManagerOpen || updateModalOpen}
          user={user}
        />
      ) : null}
    </div>
  );
}
