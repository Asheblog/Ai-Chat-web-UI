// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClientUpdateCheckResult } from "@aichat/shared/client-update";
import { UpdatePromptModal } from "./UpdatePromptModal";

afterEach(() => {
  cleanup();
});

function makeUpdateResult(): ClientUpdateCheckResult {
  return {
    status: "update-available",
    checkedAt: "2026-12-15T10:00:00.000Z",
    currentVersion: "2.3.0",
    update: {
      currentVersion: "2.3.0",
      latestVersion: "2.4.0",
      tagName: "v2.4.0",
      releaseName: "AIChat v2.4.0",
      publishedAt: "2026-12-15T06:00:00Z",
      releaseNotes: "- 新增 Windows 在线升级提示\n- 修复若干问题",
      releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v2.4.0",
      downloadUrl:
        "https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v2.4.0/aichat-desktop-2.4.0-win-x64.exe",
      assetName: "aichat-desktop-2.4.0-win-x64.exe",
      assetSize: 84_200_000,
      checksumUrl:
        "https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v2.4.0/aichat-desktop-2.4.0-win-x64.exe.sha256",
    },
  };
}

describe("UpdatePromptModal", () => {
  it("renders checking state", () => {
    render(
      <UpdatePromptModal
        checking
        currentVersion="2.3.0"
        onClose={vi.fn()}
        onRetry={vi.fn()}
        onSkipVersion={vi.fn()}
        platform="win32"
        result={null}
        visible
      />,
    );
    expect(screen.getByText("正在检查最新版本…")).toBeInTheDocument();
  });

  it("shows update-available with Windows SmartScreen hint, opens external download, and skips version", () => {
    const onOpenExternal = vi.fn().mockResolvedValue(true);
    const onSkipVersion = vi.fn();
    const onClose = vi.fn();

    render(
      <UpdatePromptModal
        checking={false}
        currentVersion="2.3.0"
        onClose={onClose}
        onOpenExternal={onOpenExternal}
        onRetry={vi.fn()}
        onSkipVersion={onSkipVersion}
        platform="win32"
        result={makeUpdateResult()}
        visible
      />,
    );

    expect(screen.getByText("发现新版本")).toBeInTheDocument();
    expect(screen.getByText(/SmartScreen/)).toBeInTheDocument();
    expect(screen.getByText(/aichat-desktop-2\.4\.0-win-x64\.exe/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "下载 Windows 安装包" }));
    expect(onOpenExternal).toHaveBeenCalledWith(
      "https://github.com/Asheblog/Ai-Chat-web-UI/releases/download/v2.4.0/aichat-desktop-2.4.0-win-x64.exe",
    );

    fireEvent.click(screen.getByRole("button", { name: "跳过此版本" }));
    expect(onSkipVersion).toHaveBeenCalledWith("2.4.0");
    expect(onClose).toHaveBeenCalled();
  });

  it("renders up-to-date state", () => {
    render(
      <UpdatePromptModal
        checking={false}
        currentVersion="2.4.0"
        onClose={vi.fn()}
        onRetry={vi.fn()}
        onSkipVersion={vi.fn()}
        platform="win32"
        result={{
          status: "up-to-date",
          checkedAt: "2026-12-15T10:00:00.000Z",
          currentVersion: "2.4.0",
          latestVersion: "2.4.0",
          releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/tag/v2.4.0",
        }}
        visible
      />,
    );
    expect(screen.getByText("当前已是最新版本（v2.4.0）。")).toBeInTheDocument();
  });

  it("renders error state and invokes retry", () => {
    const onRetry = vi.fn();
    render(
      <UpdatePromptModal
        checking={false}
        currentVersion="2.3.0"
        onClose={vi.fn()}
        onRetry={onRetry}
        onSkipVersion={vi.fn()}
        platform="win32"
        result={{
          status: "error",
          checkedAt: "2026-12-15T10:00:00.000Z",
          currentVersion: "2.3.0",
          code: "network",
          message: "网络不可达",
          releaseUrl: "https://github.com/Asheblog/Ai-Chat-web-UI/releases/latest",
        }}
        visible
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("网络不可达");
    fireEvent.click(screen.getByRole("button", { name: "重试" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
