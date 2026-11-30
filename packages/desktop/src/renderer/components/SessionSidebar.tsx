import {
  ArrowLeftRight,
  Eraser,
  MoreHorizontal,
  Pencil,
  Pin,
  PinOff,
  Plus,
  RefreshCw,
  Search,
  Settings,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useState, type RefObject } from "react";
import type { ChatSession, DesktopUser, ServerProfile } from "../../shared/types";
import { Button, ConfirmModal, IconButton, Modal } from "./common/Primitives";

type DateBucket = {
  key: "today" | "week" | "earlier";
  label: string;
  items: ChatSession[];
};

function groupRecentSessionsByDate(sessions: ChatSession[], now = new Date()): DateBucket[] {
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOfSevenDays = startOfToday - 6 * 24 * 60 * 60 * 1000;

  const today: ChatSession[] = [];
  const week: ChatSession[] = [];
  const earlier: ChatSession[] = [];

  for (const session of sessions) {
    const rawDate = session.lastMessageAt || session.createdAt;
    const timestamp = rawDate ? new Date(rawDate).getTime() : Number.NaN;
    if (!Number.isFinite(timestamp)) {
      earlier.push(session);
    } else if (timestamp >= startOfToday) {
      today.push(session);
    } else if (timestamp >= startOfSevenDays) {
      week.push(session);
    } else {
      earlier.push(session);
    }
  }

  const buckets: DateBucket[] = [];
  if (today.length > 0) buckets.push({ key: "today", label: "今天", items: today });
  if (week.length > 0) buckets.push({ key: "week", label: "近 7 天", items: week });
  if (earlier.length > 0) buckets.push({ key: "earlier", label: "更早", items: earlier });
  return buckets;
}

type ActionMenuAnchor = {
  session: ChatSession;
  x: number;
  y: number;
};

export function SessionSidebar({
  sessions,
  activeSessionId,
  activeServer,
  user,
  searchInputRef,
  errorMessage = null,
  onDismissError,
  onRetryError,
  isRefreshingSessions = false,
  onRefreshSessions,
  onSelectSession,
  onNewChat,
  onTogglePin,
  onRenameSession,
  onClearMessages,
  onDeleteSession,
  onOpenSettings,
  onOpenServers,
  onClose,
}: {
  sessions: ChatSession[];
  activeSessionId: number | null;
  activeServer: ServerProfile | null;
  user: DesktopUser;
  searchInputRef?: RefObject<HTMLInputElement>;
  errorMessage?: string | null;
  onDismissError?: () => void;
  onRetryError?: () => void;
  isRefreshingSessions?: boolean;
  onRefreshSessions?: () => void;
  onSelectSession: (session: ChatSession) => void;
  onNewChat: () => void;
  onTogglePin: (session: ChatSession) => void;
  onRenameSession: (session: ChatSession, newTitle: string) => Promise<void>;
  onClearMessages: (session: ChatSession) => Promise<void> | void;
  onDeleteSession: (session: ChatSession) => Promise<void> | void;
  onOpenSettings: () => void;
  onOpenServers: () => void;
  onClose?: () => void;
}) {
  const [search, setSearch] = useState("");
  const [menuAnchor, setMenuAnchor] = useState<ActionMenuAnchor | null>(null);
  const [renameTarget, setRenameTarget] = useState<ChatSession | null>(null);
  const [renameText, setRenameText] = useState("");
  const [renameError, setRenameError] = useState<string | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const [clearTarget, setClearTarget] = useState<ChatSession | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<ChatSession | null>(null);

  const { pinned, recentBuckets, recentCount } = useMemo(() => {
    const query = search.trim().toLowerCase();
    const filtered = query
      ? sessions.filter((s) =>
          `${s.title} ${s.modelLabel ?? ""} ${s.lastMessagePreview ?? ""}`
            .toLowerCase()
            .includes(query),
        )
      : sessions;

    const recentList = filtered.filter((s) => !s.pinnedAt);
    return {
      pinned: filtered.filter((s) => Boolean(s.pinnedAt)),
      recentBuckets: groupRecentSessionsByDate(recentList),
      recentCount: recentList.length,
    };
  }, [search, sessions]);

  useEffect(() => {
    if (!menuAnchor) return;
    const close = () => setMenuAnchor(null);
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [menuAnchor]);

  const openMenuAt = (session: ChatSession, clientX: number, clientY: number) => {
    const x = Math.min(window.innerWidth - 190, Math.max(12, clientX));
    const y = Math.min(window.innerHeight - 170, Math.max(52, clientY));
    setMenuAnchor({ session, x, y });
  };

  const handleConfirmRename = async () => {
    if (!renameTarget) return;
    const trimmed = renameText.trim();
    if (!trimmed) return;
    setRenameError(null);
    setIsRenaming(true);
    try {
      await onRenameSession(renameTarget, trimmed);
      setRenameTarget(null);
    } catch (error) {
      setRenameError(
        error instanceof Error && error.message ? error.message : "重命名失败，请重试。",
      );
    } finally {
      setIsRenaming(false);
    }
  };

  return (
    <aside aria-label="会话列表侧栏" style={{ display: "flex", flexDirection: "column", height: "100%" }}>
      <div className="sidebar-top">
        <div className="sidebar-actions-row">
          <Button
            fullWidth
            icon={<Plus size={15} />}
            label="新建对话"
            onClick={onNewChat}
            size="sm"
          />
          {onRefreshSessions ? (
            <IconButton
              disabled={isRefreshingSessions}
              icon={<RefreshCw className={isRefreshingSessions ? "spin" : ""} size={15} />}
              label="刷新会话列表"
              onClick={onRefreshSessions}
            />
          ) : null}
          {onClose ? (
            <IconButton ghost icon={<X size={16} />} label="关闭会话列表" onClick={onClose} />
          ) : null}
        </div>

        <div className="search-box">
          <Search color="var(--tertiary-fg)" size={14} />
          <input
            ref={searchInputRef}
            aria-label="搜索会话"
            onChange={(e) => setSearch(e.target.value)}
            placeholder="搜索会话标题…"
            type="text"
            value={search}
          />
          {search.length > 0 ? (
            <button
              aria-label="清除会话搜索"
              className="input-group-action"
              onClick={() => setSearch("")}
              style={{ width: 22, height: 22 }}
              type="button"
            >
              <XCircle size={14} />
            </button>
          ) : null}
        </div>
      </div>

      {errorMessage ? (
        <div
          className="notice-banner notice-banner--error"
          role="alert"
          style={{ borderRadius: 0, borderLeft: "none", borderRight: "none" }}
        >
          <span style={{ flex: 1, fontSize: 12 }}>{errorMessage}</span>
          {onRetryError ? (
            <button
              aria-label="重新加载工作区"
              className="icon-btn icon-btn--ghost"
              onClick={onRetryError}
              style={{ width: 24, height: 24, color: "var(--danger)" }}
              type="button"
            >
              <RefreshCw size={13} />
            </button>
          ) : null}
          {onDismissError ? (
            <button
              aria-label="关闭错误提示"
              className="icon-btn icon-btn--ghost"
              onClick={onDismissError}
              style={{ width: 24, height: 24, color: "var(--danger)" }}
              type="button"
            >
              <X size={13} />
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="sidebar-list">
        {pinned.length > 0 ? (
          <div className="sidebar-group">
            <div className="sidebar-group-title">置顶会话</div>
            {pinned.map((s) => (
              <SessionRow
                key={s.id}
                active={s.id === activeSessionId}
                onOpenMenu={(x, y) => openMenuAt(s, x, y)}
                onSelect={() => onSelectSession(s)}
                session={s}
              />
            ))}
          </div>
        ) : null}

        {recentCount === 0 && pinned.length === 0 ? (
          <div className="sidebar-group">
            <div className="sidebar-group-title">最近对话 (0)</div>
            <div style={{ padding: "10px 8px", fontSize: 12, color: "var(--tertiary-fg)" }}>
              {search ? "未找到匹配的会话" : "暂无会话，点击上方按钮开始"}
            </div>
          </div>
        ) : (
          recentBuckets.map((bucket) => (
            <div key={bucket.key} className="sidebar-group">
              <div className="sidebar-group-title">
                {bucket.label} (<span className="num-mono">{bucket.items.length}</span>)
              </div>
              {bucket.items.map((s) => (
                <SessionRow
                  key={s.id}
                  active={s.id === activeSessionId}
                  onOpenMenu={(x, y) => openMenuAt(s, x, y)}
                  onSelect={() => onSelectSession(s)}
                  session={s}
                />
              ))}
            </div>
          ))
        )}
      </div>

      <div className="sidebar-footer">
        <button
          aria-label={`切换或管理服务器，当前 ${activeServer?.name || activeServer?.endpoint || "未选择"}`}
          className="sidebar-server-btn"
          onClick={onOpenServers}
          type="button"
        >
          <span className="status-dot" />
          <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textAlign: "left" }}>
            {activeServer?.name || activeServer?.endpoint || "未选择服务端"}
          </span>
          <ArrowLeftRight color="var(--signal-text)" size={14} />
        </button>

        <div className="sidebar-user-row">
          <div className="sidebar-user-left">
            <div className="user-avatar">{(user.username || "U").slice(0, 1).toUpperCase()}</div>
            <div className="user-meta">
              <span className="user-name">{user.username}</span>
              <span className="user-role">{user.role === "ADMIN" ? "管理员" : "成员"}</span>
            </div>
          </div>
          <IconButton icon={<Settings size={15} />} label="打开设置" onClick={onOpenSettings} />
        </div>
      </div>

      {menuAnchor ? (
        <>
          <div className="context-menu-backdrop" onMouseDown={() => setMenuAnchor(null)} />
          <div
            className="context-menu-panel"
            role="menu"
            style={{ left: menuAnchor.x, top: menuAnchor.y }}
          >
            <button
              className="context-menu-item"
              onClick={() => {
                const target = menuAnchor.session;
                setMenuAnchor(null);
                onTogglePin(target);
              }}
              role="menuitem"
              type="button"
            >
              {menuAnchor.session.pinnedAt ? <PinOff size={14} /> : <Pin size={14} />}
              <span>{menuAnchor.session.pinnedAt ? "取消置顶" : "置顶会话"}</span>
            </button>
            <button
              className="context-menu-item"
              onClick={() => {
                const target = menuAnchor.session;
                setMenuAnchor(null);
                setRenameError(null);
                setRenameTarget(target);
                setRenameText(target.title || "");
              }}
              role="menuitem"
              type="button"
            >
              <Pencil size={14} />
              <span>重命名会话</span>
            </button>
            <button
              className="context-menu-item"
              onClick={() => {
                const target = menuAnchor.session;
                setMenuAnchor(null);
                setClearTarget(target);
              }}
              role="menuitem"
              type="button"
            >
              <Eraser size={14} />
              <span>清空历史消息</span>
            </button>
            <button
              className="context-menu-item context-menu-item--danger"
              onClick={() => {
                const target = menuAnchor.session;
                setMenuAnchor(null);
                setDeleteTarget(target);
              }}
              role="menuitem"
              type="button"
            >
              <Trash2 size={14} />
              <span>删除会话</span>
            </button>
          </div>
        </>
      ) : null}

      <Modal
        footer={
          <>
            <Button
              label="取消"
              onClick={() => {
                setRenameTarget(null);
                setRenameError(null);
              }}
              variant="secondary"
            />
            <Button
              disabled={!renameText.trim() || isRenaming}
              label="保存"
              loading={isRenaming}
              onClick={() => void handleConfirmRename()}
            />
          </>
        }
        onClose={() => {
          setRenameTarget(null);
          setRenameError(null);
        }}
        size="sm"
        title="重命名会话"
        visible={Boolean(renameTarget)}
      >
        <input
          aria-label="新的会话标题"
          autoFocus
          className="input-control"
          onChange={(e) => setRenameText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") {
              e.preventDefault();
              void handleConfirmRename();
            }
          }}
          placeholder="输入新的会话标题"
          type="text"
          value={renameText}
        />
        {renameError ? (
          <div className="notice-banner notice-banner--error" role="alert">
            <span>{renameError}</span>
          </div>
        ) : null}
      </Modal>

      <ConfirmModal
        confirmLabel="清空"
        destructive
        message={
          clearTarget
            ? `确定要清空「${clearTarget.title || "该对话"}」的所有消息吗？`
            : ""
        }
        onCancel={() => setClearTarget(null)}
        onConfirm={() => {
          if (clearTarget) void onClearMessages(clearTarget);
          setClearTarget(null);
        }}
        title="清空历史消息"
        visible={Boolean(clearTarget)}
      />

      <ConfirmModal
        confirmLabel="删除"
        destructive
        message={
          deleteTarget
            ? `确定要删除「${deleteTarget.title || "未命名对话"}」吗？`
            : ""
        }
        onCancel={() => setDeleteTarget(null)}
        onConfirm={() => {
          if (deleteTarget) void onDeleteSession(deleteTarget);
          setDeleteTarget(null);
        }}
        title="删除会话"
        visible={Boolean(deleteTarget)}
      />
    </aside>
  );
}

function SessionRow({
  session,
  active,
  onSelect,
  onOpenMenu,
}: {
  session: ChatSession;
  active: boolean;
  onSelect: () => void;
  onOpenMenu: (x: number, y: number) => void;
}) {
  const title = session.title?.trim() || "未命名对话";
  return (
    <div
      className={`session-row ${active ? "session-row--active" : ""}`}
      onContextMenu={(event) => {
        event.preventDefault();
        onOpenMenu(event.clientX, event.clientY);
      }}
    >
      <button
        aria-current={active ? "page" : undefined}
        className="session-row-main"
        onClick={onSelect}
        type="button"
      >
        <div className="session-row-title-line">
          {session.pinnedAt ? <Pin color="var(--signal-text)" size={12} style={{ flexShrink: 0 }} /> : null}
          <span className="session-row-title">{title}</span>
        </div>
        <div className="session-row-sub">
          {session.modelLabel || session.modelRawId || "默认模型"}
          {session._count?.messages ? (
            <span className="num-mono"> · {session._count.messages} 条</span>
          ) : null}
        </div>
      </button>

      <button
        aria-label={`${title} 的会话操作`}
        className="session-row-more"
        onClick={(event) => {
          const rect = event.currentTarget.getBoundingClientRect();
          onOpenMenu(rect.right - 160, rect.bottom + 4);
        }}
        type="button"
      >
        <MoreHorizontal size={15} />
      </button>
    </div>
  );
}
