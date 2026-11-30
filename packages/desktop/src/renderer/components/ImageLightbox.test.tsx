// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useState } from "react";
import type { DesktopBridge } from "../../shared/ipc-contract";
import { ImageLightbox } from "./ImageLightbox";

const DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
const REMOTE_URI = `aichat-media://asset?profileId=${encodeURIComponent(
  "profile-1",
)}&url=${encodeURIComponent("https://chat.example.com/api/files/report.png")}`;

afterEach(() => {
  cleanup();
  delete (window as { aichatDesktop?: DesktopBridge }).aichatDesktop;
});

function TriggerHarness({ imageUri = DATA_URI }: { imageUri?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button onClick={() => setOpen(true)} type="button">
        查看大图
      </button>
      <ImageLightbox
        imageUri={imageUri}
        onClose={() => setOpen(false)}
        visible={open}
      />
    </>
  );
}

describe("ImageLightbox", () => {
  it("moves focus into the dialog and restores it to the trigger on close", async () => {
    render(<TriggerHarness />);
    const trigger = screen.getByRole("button", { name: "查看大图" });
    trigger.focus();
    fireEvent.click(trigger);

    expect(screen.getByRole("dialog")).toHaveAttribute("aria-modal", "true");
    const close = screen.getByRole("button", { name: "关闭" });
    await waitFor(() => expect(close).toHaveFocus());

    fireEvent.keyDown(close, { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("cycles Tab inside the lightbox instead of reaching the page behind it", async () => {
    render(<TriggerHarness />);
    fireEvent.click(screen.getByRole("button", { name: "查看大图" }));

    const close = screen.getByRole("button", { name: "关闭" });
    await waitFor(() => expect(close).toHaveFocus());

    fireEvent.keyDown(close, { key: "Tab", shiftKey: true });
    expect(screen.getByRole("button", { name: "另存为" })).toHaveFocus();

    fireEvent.keyDown(screen.getByRole("button", { name: "另存为" }), { key: "Tab" });
    expect(close).toHaveFocus();
  });

  it("keeps zoom when the parent re-renders", () => {
    const { rerender } = render(
      <ImageLightbox imageUri={DATA_URI} onClose={() => undefined} visible />,
    );
    fireEvent.click(screen.getByRole("button", { name: "放大" }));
    expect(screen.getByRole("button", { name: "重置缩放" })).toHaveTextContent("125%");

    rerender(<ImageLightbox imageUri={DATA_URI} onClose={() => undefined} visible />);

    expect(screen.getByRole("button", { name: "重置缩放" })).toHaveTextContent("125%");
  });

  it("copies remote images through the native bridge instead of the canvas", async () => {
    const copyRemoteImage = vi.fn().mockResolvedValue(true);
    const copyImageDataUrl = vi.fn();
    (window as { aichatDesktop?: Partial<DesktopBridge> }).aichatDesktop = {
      native: { copyRemoteImage, copyImageDataUrl } as unknown as DesktopBridge["native"],
    };

    render(
      <ImageLightbox
        endpoint="https://chat.example.com"
        imageUri={REMOTE_URI}
        onClose={() => undefined}
        profileId="profile-1"
        visible
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "复制图片" }));

    await waitFor(() =>
      expect(screen.getByText("已复制图片到剪贴板。")).toBeInTheDocument(),
    );
    expect(copyRemoteImage).toHaveBeenCalledWith({
      profileId: "profile-1",
      endpoint: "https://chat.example.com",
      url: "https://chat.example.com/api/files/report.png",
    });
    expect(copyImageDataUrl).not.toHaveBeenCalled();
  });

  it("offers a save fallback when remote copy is unavailable", async () => {
    (window as { aichatDesktop?: Partial<DesktopBridge> }).aichatDesktop = {
      native: {} as unknown as DesktopBridge["native"],
    };

    render(
      <ImageLightbox
        endpoint="https://chat.example.com"
        imageUri={REMOTE_URI}
        onClose={() => undefined}
        profileId="profile-1"
        visible
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "复制图片" }));

    await waitFor(() =>
      expect(screen.getByText("复制图片失败，请改用「另存为」。")).toBeInTheDocument(),
    );
  });

  it("copies data URL images through the clipboard image bridge", async () => {
    const copyImageDataUrl = vi.fn().mockResolvedValue(true);
    const copyRemoteImage = vi.fn();
    (window as { aichatDesktop?: Partial<DesktopBridge> }).aichatDesktop = {
      native: { copyImageDataUrl, copyRemoteImage } as unknown as DesktopBridge["native"],
    };

    render(<ImageLightbox imageUri={DATA_URI} onClose={() => undefined} visible />);
    fireEvent.click(screen.getByRole("button", { name: "复制图片" }));

    await waitFor(() =>
      expect(screen.getByText("已复制图片到剪贴板。")).toBeInTheDocument(),
    );
    expect(copyImageDataUrl).toHaveBeenCalledWith(DATA_URI);
    expect(copyRemoteImage).not.toHaveBeenCalled();
  });

  it("saves a data URL image through the native bridge", async () => {
    const saveDataUrl = vi.fn().mockResolvedValue({ ok: true, filePath: "C:\\tmp\\a.png" });
    (window as { aichatDesktop?: Partial<DesktopBridge> }).aichatDesktop = {
      native: { saveDataUrl } as unknown as DesktopBridge["native"],
    };

    render(<ImageLightbox imageUri={DATA_URI} onClose={() => undefined} visible />);
    fireEvent.click(screen.getByRole("button", { name: "另存为" }));

    await waitFor(() => expect(screen.getByText("图片已保存。")).toBeInTheDocument());
    expect(saveDataUrl).toHaveBeenCalledWith(
      expect.objectContaining({ suggestedName: "aichat-image.png" }),
    );
  });
});
