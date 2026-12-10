// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApiClient } from "../api/desktop-api-client";
import { DEFAULT_DESKTOP_PREFERENCES } from "../domain/preferences";
import {
  canSubmitPersonalSettings,
  initialPersonalSettingsState,
  personalSettingsReducer,
  SettingsView,
} from "./SettingsView";

const currentDir = dirname(fileURLToPath(import.meta.url));

afterEach(() => {
  cleanup();
});

function createMockApiClient(overrides?: Partial<DesktopApiClient>) {
  const getPersonalSettings = vi.fn().mockResolvedValue({
    personal_prompt: "用大白话精简回答",
    context_enabled: true,
  });
  const updatePersonalSettings = vi.fn().mockResolvedValue({
    personal_prompt: "用大白话精简回答",
    context_enabled: true,
  });
  const getAppInfo = vi.fn().mockResolvedValue({ version: "2.1.0" });

  return {
    getPersonalSettings,
    updatePersonalSettings,
    getAppInfo,
    apiClient: {
      getPersonalSettings,
      updatePersonalSettings,
      getAppInfo,
      ...overrides,
    } as unknown as DesktopApiClient,
  };
}

function renderSettings(options?: {
  apiClient?: DesktopApiClient;
  onBack?: () => void;
  onLogout?: () => void;
  onOpenServers?: () => void;
  onUpdatePreferences?: (patch: Partial<typeof DEFAULT_DESKTOP_PREFERENCES>) => void;
  preferences?: typeof DEFAULT_DESKTOP_PREFERENCES;
  suspended?: boolean;
}) {
  const mocks = createMockApiClient();
  const onBack = options?.onBack ?? vi.fn();
  const onLogout = options?.onLogout ?? vi.fn();
  const onOpenServers = options?.onOpenServers ?? vi.fn();
  const onUpdatePreferences = options?.onUpdatePreferences ?? vi.fn();

  const view = render(
    <SettingsView
      activeServer={{
        id: "srv-1",
        name: "Studio",
        endpoint: "https://chat.example.com",
        lastConnectedAt: "2026-11-30T10:00:00.000Z",
      }}
      apiClient={options?.apiClient ?? mocks.apiClient}
      desktopVersion="1.0.0"
      isLoggingOut={false}
      onBack={onBack}
      onLogout={onLogout}
      onOpenServers={onOpenServers}
      onUpdatePreferences={onUpdatePreferences}
      preferences={options?.preferences ?? DEFAULT_DESKTOP_PREFERENCES}
      suspended={options?.suspended}
      user={{ id: 1, username: "alice", role: "ADMIN", status: "ACTIVE" }}
    />,
  );

  return {
    ...view,
    ...mocks,
    onBack,
    onLogout,
    onOpenServers,
    onUpdatePreferences,
  };
}

describe("SettingsView", () => {
  it("guards personal settings reducer against stale scopes and failed loads", () => {
    const loading = personalSettingsReducer(initialPersonalSettingsState, {
      type: "reload",
      scope: 2,
    });
    expect(canSubmitPersonalSettings(loading)).toBe(false);

    const ignoredStale = personalSettingsReducer(loading, {
      type: "loaded",
      scope: 1,
      prompt: "stale",
      contextEnabled: false,
    });
    expect(ignoredStale.status).toBe("loading");

    const failed = personalSettingsReducer(loading, {
      type: "failed",
      scope: 2,
      message: "network error",
    });
    expect(canSubmitPersonalSettings(failed)).toBe(false);

    const ready = personalSettingsReducer(loading, {
      type: "loaded",
      scope: 2,
      prompt: "be concise",
      contextEnabled: true,
    });
    expect(canSubmitPersonalSettings(ready)).toBe(true);
  });

  it("renders as an accessible 4-tab modal and switches cleanly across all tabs", async () => {
    const { onUpdatePreferences, onOpenServers } = renderSettings();

    const dialog = screen.getByRole("dialog", { name: "设置与偏好" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByText("v1.0.0")).toBeInTheDocument();

    // Tab 1: 外观与常规 (default active)
    const generalTab = screen.getByRole("tab", { name: "外观与常规" });
    expect(generalTab).toHaveAttribute("aria-selected", "true");

    fireEvent.click(screen.getByRole("button", { name: "深色" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ themeMode: "dark" });

    fireEvent.click(screen.getByRole("switch", { name: "同步服务端品牌色" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ syncServerBrand: false });

    fireEvent.click(screen.getByRole("button", { name: "Ctrl/Cmd + Enter" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ sendKeyMode: "ctrl_enter" });

    fireEvent.click(screen.getByRole("switch", { name: "桌面完成通知" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ desktopNotifications: false });

    const closeToTraySwitch = screen.getByRole("switch", { name: "关闭窗口时最小化到托盘" });
    expect(closeToTraySwitch).toHaveAttribute("aria-checked", "true");
    fireEvent.click(closeToTraySwitch);
    expect(onUpdatePreferences).toHaveBeenCalledWith({ closeToTray: false });

    // Tab 3: 对话默认
    fireEvent.click(screen.getByRole("tab", { name: "对话默认" }));
    expect(screen.getByRole("tab", { name: "对话默认" })).toHaveAttribute("aria-selected", "true");

    fireEvent.click(screen.getByRole("switch", { name: "新对话默认深度思考" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ defaultReasoningEnabled: false });

    fireEvent.click(screen.getByRole("switch", { name: "默认展开思维链" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ defaultCotExpanded: true });

    fireEvent.click(screen.getByRole("switch", { name: "新对话默认联网搜索" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ defaultWebSearchEnabled: true });

    // Tab 4: 账号与服务器
    fireEvent.click(screen.getByRole("tab", { name: "账号与服务器" }));
    expect(screen.getByText("alice")).toBeInTheDocument();
    expect(screen.getByText("管理员")).toBeInTheDocument();
    expect(screen.getByText("Studio")).toBeInTheDocument();
    expect(screen.getByText("https://chat.example.com")).toBeInTheDocument();
    await waitFor(() => {
      expect(screen.getByText("2.1.0")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "管理或切换服务器" }));
    expect(onOpenServers).toHaveBeenCalledTimes(1);

    // Keyboard arrow navigation cycles tabs
    const accountTab = screen.getByRole("tab", { name: "账号与服务器" });
    fireEvent.keyDown(accountTab, { key: "ArrowDown" });
    expect(screen.getByRole("tab", { name: "外观与常规" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
  });

  it("toggles 关闭窗口时最小化到托盘 switch and reflects disabled preference", async () => {
    const first = renderSettings();
    const enabled = screen.getByRole("switch", { name: "关闭窗口时最小化到托盘" });
    expect(enabled).toHaveAttribute("aria-checked", "true");
    expect(
      screen.getByText(
        "点击关闭按钮时隐藏到系统托盘（macOS 为菜单栏），右键托盘图标可彻底退出",
      ),
    ).toBeInTheDocument();
    fireEvent.click(enabled);
    expect(first.onUpdatePreferences).toHaveBeenCalledWith({ closeToTray: false });

    // Flush the pending mount-time async loads before unmounting.
    await waitFor(() => {
      expect(first.getPersonalSettings).toHaveBeenCalledTimes(1);
      expect(first.getAppInfo).toHaveBeenCalledTimes(1);
    });
    cleanup();

    const second = renderSettings({
      preferences: { ...DEFAULT_DESKTOP_PREFERENCES, closeToTray: false },
    });
    const disabled = screen.getByRole("switch", { name: "关闭窗口时最小化到托盘" });
    expect(disabled).toHaveAttribute("aria-checked", "false");
    fireEvent.click(disabled);
    expect(second.onUpdatePreferences).toHaveBeenCalledWith({ closeToTray: true });
    await waitFor(() => {
      expect(second.getAppInfo).toHaveBeenCalledTimes(1);
    });
  });

  it("blocks personal settings save on initial failure, enables after retry, and preserves drafts across tab switches", async () => {
    const getPersonalSettings = vi
      .fn()
      .mockRejectedValueOnce(new Error("临时网络错误"))
      .mockResolvedValueOnce({
        personal_prompt: "用中文回答",
        context_enabled: false,
      });
    const updatePersonalSettings = vi.fn().mockResolvedValue({
      personal_prompt: "用中文回答（更新）",
      context_enabled: true,
    });
    const getAppInfo = vi.fn().mockResolvedValue({ version: "2.1.0" });

    const apiClient = {
      getPersonalSettings,
      updatePersonalSettings,
      getAppInfo,
    } as unknown as DesktopApiClient;

    renderSettings({ apiClient });

    // Personal settings fetch starts on mount; switching to 个人偏好 shows failure guard
    fireEvent.click(screen.getByRole("tab", { name: "个人偏好" }));

    await waitFor(() => {
      expect(screen.getByText("读取服务端个人设置失败")).toBeInTheDocument();
    });
    expect(screen.queryByRole("button", { name: "保存并同步到服务端" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "重新读取" }));

    await waitFor(() => {
      expect(screen.getByLabelText("个人默认提示词 (Personal Prompt)")).toHaveValue("用中文回答");
    });

    fireEvent.change(screen.getByLabelText("个人默认提示词 (Personal Prompt)"), {
      target: { value: "用中文回答（更新）" },
    });
    fireEvent.click(screen.getByRole("switch", { name: "会话上下文" }));

    // Switch away to 对话默认 and back to 个人偏好: unsaved draft and switch state must persist
    fireEvent.click(screen.getByRole("tab", { name: "对话默认" }));
    expect(screen.getByRole("switch", { name: "新对话默认深度思考" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("tab", { name: "个人偏好" }));

    expect(screen.getByLabelText("个人默认提示词 (Personal Prompt)")).toHaveValue(
      "用中文回答（更新）",
    );
    expect(screen.getByRole("switch", { name: "会话上下文" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(getPersonalSettings).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByRole("button", { name: "保存并同步到服务端" }));

    await waitFor(() => {
      expect(updatePersonalSettings).toHaveBeenCalledWith({
        personal_prompt: "用中文回答（更新）",
        context_enabled: true,
      });
      expect(screen.getByRole("status")).toHaveTextContent("个人设置已同步到服务端。");
    });
  });

  it("closes on close button, backdrop click, and Escape, while isolating ConfirmModal Escape", async () => {
    const { container, onBack, onLogout } = renderSettings();

    // Clicking inside modal panel does not dismiss
    fireEvent.mouseDown(screen.getByRole("dialog", { name: "设置与偏好" }));
    expect(onBack).not.toHaveBeenCalled();

    // Clicking backdrop dismisses modal
    const backdrop = container.querySelector(".settings-modal-backdrop");
    expect(backdrop).not.toBeNull();
    fireEvent.mouseDown(backdrop!);
    expect(onBack).toHaveBeenCalledTimes(1);

    // Close button dismisses modal
    fireEvent.click(screen.getByRole("button", { name: "关闭设置" }));
    expect(onBack).toHaveBeenCalledTimes(2);

    // Escape closes modal when ConfirmModal is closed
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onBack).toHaveBeenCalledTimes(3);

    // Open logout ConfirmModal: Escape must close ONLY ConfirmModal, NOT SettingsView
    fireEvent.click(screen.getByRole("tab", { name: "账号与服务器" }));
    fireEvent.click(screen.getByRole("button", { name: "退出当前账号" }));

    const confirmDialog = screen.getByRole("dialog", { name: "退出当前账号" });
    expect(confirmDialog).toBeInTheDocument();

    fireEvent.mouseDown(backdrop!);
    expect(onBack).toHaveBeenCalledTimes(3);

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "退出当前账号" })).not.toBeInTheDocument();
    });
    expect(onBack).toHaveBeenCalledTimes(3);
    expect(screen.getByRole("dialog", { name: "设置与偏好" })).toBeInTheDocument();

    // Confirming logout invokes onLogout
    fireEvent.click(screen.getByRole("button", { name: "退出当前账号" }));
    const confirmModal = screen.getByRole("dialog", { name: "退出当前账号" });
    fireEvent.click(within(confirmModal).getByRole("button", { name: "退出" }));
    expect(onLogout).toHaveBeenCalledTimes(1);
  });

  it("ignores Escape and backdrop clicks while suspended by a stacked modal", async () => {
    const { container, onBack, getPersonalSettings, getAppInfo } = renderSettings({
      suspended: true,
    });
    await waitFor(() => {
      expect(getPersonalSettings).toHaveBeenCalledTimes(1);
      expect(getAppInfo).toHaveBeenCalledTimes(1);
    });
    const backdrop = container.querySelector(".settings-modal-backdrop");
    expect(backdrop).not.toBeNull();

    fireEvent.mouseDown(backdrop!);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onBack).not.toHaveBeenCalled();
  });

  it("enforces full-width chat layout and compact 640x460 settings modal CSS contract", () => {
    const tokensCss = readFileSync(resolve(currentDir, "../styles/tokens.css"), "utf8");
    const appCss = readFileSync(resolve(currentDir, "../styles/app.css"), "utf8");

    expect(tokensCss).not.toContain("--chat-max-width");
    expect(appCss).not.toContain("--chat-max-width");
    expect(appCss).toMatch(/\.chat-column\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*none;/s);
    expect(appCss).toMatch(/\.composer-inner\s*\{[^}]*width:\s*100%;[^}]*max-width:\s*none;/s);
    expect(appCss).toMatch(/\.msg-user-bubble\s*\{[^}]*max-width:\s*min\(72%,\s*720px\);/s);
    expect(appCss).toMatch(
      /\.settings-modal\s*\{[^}]*width:\s*min\(640px,\s*100%\);[^}]*height:\s*min\(460px,\s*calc\(100vh - 64px\)\);/s,
    );
    expect(appCss).toContain("@media (max-width: 767px)");
    expect(appCss).toContain("--chat-edge-padding: 16px");
    expect(appCss).toContain("padding: 20px var(--chat-edge-padding) 24px");
    expect(appCss).toContain("padding: 10px var(--chat-edge-padding) 16px");
    expect(appCss).toContain("@media (width < 620px)");
  });

  it("lets Escape cancel the discard confirmation without losing unsaved personal preferences", async () => {
    const { container, onBack } = renderSettings();
    fireEvent.click(screen.getByRole("tab", { name: "个人偏好" }));
    const prompt = await screen.findByLabelText("个人默认提示词 (Personal Prompt)");
    prompt.focus();
    fireEvent.change(prompt, { target: { value: "暂未保存的新提示词" } });

    fireEvent.keyDown(prompt, { key: "Escape" });
    const confirm = screen.getByRole("dialog", { name: "放弃未保存的个人偏好？" });
    expect(within(confirm).getByRole("button", { name: "取消" })).toHaveFocus();
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(prompt).toHaveFocus());
    expect(prompt).toHaveValue("暂未保存的新提示词");
    expect(onBack).not.toHaveBeenCalled();

    fireEvent.mouseDown(container.querySelector(".settings-modal-backdrop")!);
    fireEvent.click(within(screen.getByRole("dialog", { name: "放弃未保存的个人偏好？" }))
      .getByRole("button", { name: "放弃更改" }));
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
