// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import NextLink from "./next-link";
import { clearDesktopWebSettingsRuntime, setDesktopWebSettingsRuntime } from "../runtime-context";

afterEach(() => {
  cleanup();
  clearDesktopWebSettingsRuntime();
  delete (window as { aichatDesktop?: unknown }).aichatDesktop;
});

describe("next/link 桌面 shim", () => {
  it("站内日志链接改为设置内切页并带上目标分栏", () => {
    const onNavigateSettingsLeaf = vi.fn();
    setDesktopWebSettingsRuntime({
      apiClient: null,
      profileId: null,
      endpoint: null,
      themeMode: "light",
      onChangeThemeMode: null,
      onNavigateSettingsLeaf,
    });

    render(
      <>
        <NextLink href="/main/logs/task-trace">查看任务追踪</NextLink>
        <NextLink href="/main/logs/system">运行日志</NextLink>
      </>,
    );

    fireEvent.click(screen.getByRole("link", { name: "查看任务追踪" }));
    expect(onNavigateSettingsLeaf).toHaveBeenCalledWith("logs-audit", { auditTab: "task-trace" });

    fireEvent.click(screen.getByRole("link", { name: "运行日志" }));
    expect(onNavigateSettingsLeaf).toHaveBeenCalledWith("logs-audit", { auditTab: "system-logs" });
  });

  it("外链交给系统浏览器，其余站内路由不触发桌面导航", () => {
    const onNavigateSettingsLeaf = vi.fn();
    const openExternal = vi.fn().mockResolvedValue(true);
    setDesktopWebSettingsRuntime({
      apiClient: null,
      profileId: null,
      endpoint: null,
      themeMode: "light",
      onChangeThemeMode: null,
      onNavigateSettingsLeaf,
    });
    (window as unknown as { aichatDesktop: unknown }).aichatDesktop = {
      native: { openExternal },
    };

    render(
      <>
        <NextLink href="https://github.com/Asheblog/Ai-Chat-web-UI">仓库</NextLink>
        <NextLink href="/main/other">其它页面</NextLink>
      </>,
    );

    fireEvent.click(screen.getByRole("link", { name: "仓库" }));
    expect(openExternal).toHaveBeenCalledWith("https://github.com/Asheblog/Ai-Chat-web-UI");
    expect(onNavigateSettingsLeaf).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("link", { name: "其它页面" }));
    expect(onNavigateSettingsLeaf).not.toHaveBeenCalled();
    expect(openExternal).toHaveBeenCalledTimes(1);
  });
});
