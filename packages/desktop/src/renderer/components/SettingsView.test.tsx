// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DesktopApiClient } from "../api/desktop-api-client";
import { DEFAULT_DESKTOP_PREFERENCES } from "../domain/preferences";
import {
  canSubmitPersonalSettings,
  initialPersonalSettingsState,
  personalSettingsReducer,
  SettingsView,
} from "./SettingsView";

afterEach(() => {
  cleanup();
});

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

  it("blocks personal settings save on initial failure and enables after successful retry", async () => {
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

    const onUpdatePreferences = vi.fn();

    render(
      <SettingsView
        activeServer={{
          id: "srv-1",
          name: "Studio",
          endpoint: "https://chat.example.com",
          lastConnectedAt: "2026-11-30T10:00:00.000Z",
        }}
        apiClient={apiClient}
        desktopVersion="1.0.0"
        isLoggingOut={false}
        onBack={vi.fn()}
        onLogout={vi.fn()}
        onOpenServers={vi.fn()}
        onUpdatePreferences={onUpdatePreferences}
        preferences={DEFAULT_DESKTOP_PREFERENCES}
        user={{ id: 1, username: "alice", role: "ADMIN", status: "ACTIVE" }}
      />,
    );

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
    fireEvent.click(screen.getByRole("switch", { name: "上下文记忆 (Context Enabled)" }));
    fireEvent.click(screen.getByRole("button", { name: "保存并同步到服务端" }));

    await waitFor(() => {
      expect(updatePersonalSettings).toHaveBeenCalledWith({
        personal_prompt: "用中文回答（更新）",
        context_enabled: true,
      });
      expect(screen.getByText("个人设置已同步到服务端。")).toBeInTheDocument();
    });

    fireEvent.click(screen.getByRole("button", { name: "Ctrl/Cmd + Enter 发送" }));
    expect(onUpdatePreferences).toHaveBeenCalledWith({ sendKeyMode: "ctrl_enter" });
  });
});
