// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps } from "react";
import { ChatComposer } from "./ChatComposer";

afterEach(() => {
  cleanup();
});

function renderComposer(overrides: Partial<ComponentProps<typeof ChatComposer>> = {}) {
  const props: ComponentProps<typeof ChatComposer> = {
    value: "",
    onChangeText: vi.fn(),
    onSend: vi.fn(),
    onStop: vi.fn(),
    isStreaming: false,
    canSend: false,
    sendKeyMode: "enter",
    reasoningEnabled: true,
    onToggleReasoning: vi.fn(),
    webSearchEnabled: false,
    onToggleWebSearch: vi.fn(),
    canUseWebSearch: true,
    pythonToolEnabled: false,
    onTogglePythonTool: vi.fn(),
    canUsePythonTool: true,
    deepResearchEnabled: false,
    onToggleDeepResearch: vi.fn(),
    isVisionEnabled: true,
    selectedKbCount: 0,
    selectedSkillsCount: 0,
    onOpenExtensions: vi.fn(),
    pendingImages: [],
    onRemoveImage: vi.fn(),
    onPickImages: vi.fn(),
    onPickWorkspaceFile: vi.fn(),
    onPickRagDocument: vi.fn(),
    isUploadingDoc: false,
    sessionDocuments: [],
    onDetachDocument: vi.fn(),
    replyToMessage: null,
    onClearReply: vi.fn(),
    ...overrides,
  };
  return { ...render(<ChatComposer {...props} />), props };
}

describe("ChatComposer", () => {
  it("guards empty send for both button and Enter key", () => {
    const { props } = renderComposer({ value: "", canSend: false });

    const sendBtn = screen.getByRole("button", { name: "发送消息" });
    expect(sendBtn).toBeDisabled();
    fireEvent.click(sendBtn);
    expect(props.onSend).not.toHaveBeenCalled();

    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(props.onSend).not.toHaveBeenCalled();
  });

  it("ignores Enter during IME composition and sends after composition ends", () => {
    const { props } = renderComposer({ value: "你好", canSend: true, sendKeyMode: "enter" });
    const textarea = screen.getByLabelText("消息输入框");

    fireEvent.compositionStart(textarea);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(props.onSend).not.toHaveBeenCalled();

    fireEvent.compositionEnd(textarea);
    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(props.onSend).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true });
    expect(props.onSend).toHaveBeenCalledTimes(1);
  });

  it("supports ctrl_enter send mode without sending on plain Enter", () => {
    const { props } = renderComposer({ value: "hello", canSend: true, sendKeyMode: "ctrl_enter" });
    const textarea = screen.getByLabelText("消息输入框");

    fireEvent.keyDown(textarea, { key: "Enter" });
    expect(props.onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true });
    expect(props.onSend).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(textarea, { key: "Enter", metaKey: true });
    expect(props.onSend).toHaveBeenCalledTimes(2);
  });

  it("marks unavailable capabilities disabled and stops streaming on Escape", () => {
    const { props } = renderComposer({
      canUseWebSearch: false,
      canUsePythonTool: false,
      isStreaming: true,
      selectedKbCount: 2,
      selectedSkillsCount: 1,
    });

    expect(screen.getByRole("button", { name: "联网" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Python" })).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "工具(3)" })).toHaveAttribute("aria-pressed", "true");

    const textarea = screen.getByLabelText("消息输入框");
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(props.onStop).toHaveBeenCalledTimes(1);
  });

  it("opens attach menu with image, workspace, and RAG document choices", () => {
    const { props } = renderComposer();
    fireEvent.click(screen.getByRole("button", { name: "添加图片或文档" }));

    fireEvent.click(screen.getByRole("menuitem", { name: /上传工作区文件/ }));
    expect(props.onPickWorkspaceFile).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "添加图片或文档" }));
    fireEvent.click(screen.getByRole("menuitem", { name: /上传会话文档/ }));
    expect(props.onPickRagDocument).toHaveBeenCalledTimes(1);
  });

  it("accepts files dropped on the composer and clears the drop hint", () => {
    const onDropFiles = vi.fn();
    const { container } = renderComposer({ onDropFiles });
    const shell = container.querySelector(".composer-shell") as HTMLElement;

    fireEvent.dragOver(shell, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByText("松开即可添加到当前对话")).toBeInTheDocument();

    const dropped = new File(["png"], "shot.png", { type: "image/png" });
    fireEvent.drop(shell, { dataTransfer: { files: [dropped] } });

    expect(onDropFiles).toHaveBeenCalledTimes(1);
    expect(onDropFiles.mock.calls[0]?.[0]).toHaveLength(1);
    expect(screen.queryByText("松开即可添加到当前对话")).not.toBeInTheDocument();
  });

  it("pastes clipboard images without swallowing plain text paste", () => {
    const onPasteImages = vi.fn();
    renderComposer({ onPasteImages });
    const textarea = screen.getByLabelText("消息输入框");
    const pasted = new File(["png"], "pasted.png", { type: "image/png" });

    const imageResult = fireEvent.paste(textarea, {
      clipboardData: {
        items: [{ kind: "file", type: "image/png", getAsFile: () => pasted }],
        files: [],
      },
    });
    expect(onPasteImages).toHaveBeenCalledWith([pasted]);
    expect(imageResult).toBe(false);

    const textResult = fireEvent.paste(textarea, {
      clipboardData: { items: [], files: [] },
    });
    expect(textResult).toBe(true);
  });

  it("keeps Shift/Ctrl+Enter as a newline in enter mode and ignores Escape when idle", () => {
    const { props } = renderComposer({ value: "hello", canSend: true, sendKeyMode: "enter" });
    const textarea = screen.getByLabelText("消息输入框");

    expect(fireEvent.keyDown(textarea, { key: "Enter", shiftKey: true })).toBe(true);
    expect(fireEvent.keyDown(textarea, { key: "Enter", ctrlKey: true })).toBe(true);
    expect(props.onSend).not.toHaveBeenCalled();

    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(props.onStop).not.toHaveBeenCalled();
  });
});
