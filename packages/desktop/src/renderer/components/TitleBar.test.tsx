// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import type { ServerProfile } from "../../shared/types";
import { TitleBar } from "./TitleBar";

afterEach(() => {
  cleanup();
});

const PROFILE: ServerProfile = {
  id: "profile-1",
  name: "主服务器",
  endpoint: "https://chat.example.com",
  lastConnectedAt: "2026-01-01T00:00:00.000Z",
  brandText: "雾岛",
};

function renderTitleBar(overrides: Partial<ComponentProps<typeof TitleBar>> = {}) {
  return render(
    <TitleBar
      activeProfile={PROFILE}
      onChangeThemeMode={vi.fn()}
      onOpenServers={vi.fn()}
      platform="win32"
      themeMode="system"
      {...overrides}
    />,
  );
}

describe("TitleBar", () => {
  it("shows the server brand name in the title bar", () => {
    renderTitleBar();

    expect(screen.getByText("雾岛")).toBeInTheDocument();
    expect(screen.queryByText("AIChat Desktop")).not.toBeInTheDocument();
  });

  it("falls back to the desktop app name without a custom server brand", () => {
    renderTitleBar({ activeProfile: { ...PROFILE, brandText: null } });

    expect(screen.getByText("AIChat Desktop")).toBeInTheDocument();
  });

  it("cycles the color theme independently from the server brand name", () => {
    const onChangeThemeMode = vi.fn();
    renderTitleBar({ onChangeThemeMode });

    expect(screen.getByText("雾岛")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "切换主题，当前为跟随系统" }));
    expect(onChangeThemeMode).toHaveBeenCalledWith("light");
  });

  it("renders update pill when a newer version is available", () => {
    const onOpenUpdateModal = vi.fn();
    renderTitleBar({ availableUpdateVersion: "2.4.0", onOpenUpdateModal });

    fireEvent.click(screen.getByRole("button", { name: "发现新版本 v2.4.0，点击查看升级" }));
    expect(onOpenUpdateModal).toHaveBeenCalledTimes(1);
  });
});
