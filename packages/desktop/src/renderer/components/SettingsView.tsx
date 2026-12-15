import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Loader2, X } from "lucide-react";
import type { ClientUpdateInfo, DesktopPreferences, DesktopUser, ServerProfile } from "../../shared/types";
import type { DesktopApiClient } from "../api/desktop-api-client";
import {
  canSubmitPersonalSettings,
  initialPersonalSettingsState,
  personalSettingsReducer,
  type PersonalSettingsAction,
  type PersonalSettingsState,
  type PersonalSettingsStatus,
} from "../domain/personal-settings-state";
import { ConfirmModal, IconButton } from "./common/Primitives";

// Web 完整设置界面（个人 + 管理员系统设置）体积较大，且依赖前端 store：
// 必须懒加载，保证登录前渲染进程不引入前端状态层（App.smoke 断言 localStorage 为空）。
const DesktopWebSettingsHost = lazy(() => import("../web-settings/DesktopWebSettingsHost"));

export {
  canSubmitPersonalSettings,
  initialPersonalSettingsState,
  personalSettingsReducer,
  type PersonalSettingsAction,
  type PersonalSettingsState,
  type PersonalSettingsStatus,
};

/** 兼容旧引用：桌面端已统一使用 Web 设置导航树，不再有内建分页。 */
export type SettingsTabId = "general" | "personal" | "chat" | "account";

/**
 * 设置弹层内是否还有打开的浮层（Radix 下拉 / 弹窗 / 列表）。
 * Radix Portal 挂在 body 上，因此必须查 document；否则 Escape 会连同设置一起关掉。
 */
function hasOpenOverlayInsideSettings(): boolean {
  if (typeof document === "undefined") return false;
  return Boolean(
    document.querySelector('[data-radix-popper-content-wrapper]') ||
      document.querySelector('[role="dialog"][data-state="open"]') ||
      document.querySelector('[role="alertdialog"][data-state="open"]') ||
      document.querySelector('[role="listbox"]'),
  );
}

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
  initialLeaf,
  onUserUpdated,
  onBrandingChanged,
  availableUpdate = null,
  isCheckingUpdate = false,
  onCheckForUpdates,
  onOpenUpdateModal,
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
  /** 服务器管理等弹窗叠在上层时，设置层不再响应 Escape / 背景点击。 */
  suspended?: boolean;
  /** 打开设置时直接定位到某个叶子（例如从日志卡片跳转）。 */
  initialLeaf?: string;
  onUserUpdated?: (user: DesktopUser) => void;
  onBrandingChanged?: () => void;
  availableUpdate?: ClientUpdateInfo | null;
  isCheckingUpdate?: boolean;
  onCheckForUpdates?: () => void;
  onOpenUpdateModal?: () => void;
}) {
  const [logoutConfirmOpen, setLogoutConfirmOpen] = useState(false);
  const modalRef = useRef<HTMLDivElement>(null);
  const openerRef = useRef<Element | null | undefined>(undefined);
  const modalBlocked = logoutConfirmOpen || suspended;

  const handleClose = useCallback(() => {
    if (modalBlocked) return;
    onBack();
  }, [modalBlocked, onBack]);

  // 焦点：打开时落到弹层，关闭后回到触发按钮（Radix 子浮层自行管理内部焦点）。
  useLayoutEffect(() => {
    // StrictMode 会重跑 effect 而不真正关闭弹层：保留最初的触发元素。
    if (openerRef.current === undefined) {
      openerRef.current = document.activeElement;
    }
    modalRef.current?.focus();
    return () => {
      queueMicrotask(() => {
        // 重新挂载（StrictMode / Suspense）时不要抢焦点。
        if (modalRef.current?.isConnected) return;
        const opener = openerRef.current;
        openerRef.current = undefined;
        if (opener instanceof HTMLElement && opener.isConnected) opener.focus();
      });
    };
  }, []);

  useLayoutEffect(() => {
    modalRef.current?.toggleAttribute("inert", modalBlocked);
  }, [modalBlocked]);

  // Escape 走冒泡阶段：Radix 浮层与 ConfirmModal 在更早阶段处理并阻止传播，
  // 只有「没有子浮层打开」时才关闭整个设置弹层。
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (event.defaultPrevented) return;
      if (modalBlocked) return;
      if (hasOpenOverlayInsideSettings()) return;
      event.preventDefault();
      onBack();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [modalBlocked, onBack]);

  const handleBackdropMouseDown = (event: React.MouseEvent<HTMLDivElement>) => {
    if (modalBlocked) return;
    // 点下拉 / 弹层内部不关闭设置页
    if (hasOpenOverlayInsideSettings()) return;
    if (event.target === event.currentTarget) {
      event.preventDefault();
      handleClose();
    }
  };

  const handleUserUpdated = onUserUpdated ?? (() => {});
  const handleBrandingChanged = onBrandingChanged ?? (() => {});

  return (
    <>
      <div className="settings-modal-backdrop" onMouseDown={handleBackdropMouseDown}>
        <div
          ref={modalRef}
          aria-label="设置与偏好"
          aria-modal="true"
          className="settings-modal settings-modal--shell"
          role="dialog"
          tabIndex={-1}
        >
          <IconButton
            className="settings-close-btn settings-close-btn--floating"
            ghost
            icon={<X size={16} />}
            label="关闭设置"
            onClick={handleClose}
          />
          <Suspense
            fallback={
              <div className="settings-shell-loading" role="status">
                <Loader2 className="spin" size={18} />
                <span>正在加载设置…</span>
              </div>
            }
          >
            <DesktopWebSettingsHost
              activeServer={activeServer}
              apiClient={apiClient}
              availableUpdate={availableUpdate}
              desktopVersion={desktopVersion}
              initialLeaf={initialLeaf}
              isCheckingUpdate={isCheckingUpdate}
              isLoggingOut={isLoggingOut}
              onBrandingChanged={handleBrandingChanged}
              onCheckForUpdates={onCheckForUpdates}
              onOpenServers={onOpenServers}
              onOpenUpdateModal={onOpenUpdateModal}
              onRequestLogout={() => setLogoutConfirmOpen(true)}
              onUpdatePreferences={onUpdatePreferences}
              onUserUpdated={handleUserUpdated}
              preferences={preferences}
              user={user}
            />
          </Suspense>
        </div>
      </div>

      <ConfirmModal
        confirmLabel="退出"
        destructive
        loading={isLoggingOut}
        message="确定要退出当前账号吗？本地保存的登录凭证将被清除。"
        onCancel={() => setLogoutConfirmOpen(false)}
        onConfirm={() => {
          setLogoutConfirmOpen(false);
          onLogout();
        }}
        title="退出当前账号"
        visible={logoutConfirmOpen}
      />
    </>
  );
}
