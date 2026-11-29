import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => [
      typeof initial === "function" ? (initial as () => T)() : initial,
      vi.fn(),
    ],
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Image: () => null,
  Keyboard: { dismiss: vi.fn() },
  Pressable: () => null,
  ScrollView: () => null,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: () => null,
  TextInput: () => null,
  View: () => null,
}));
vi.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
vi.mock("../../native/haptics", () => ({ lightTap: vi.fn() }));
vi.mock("../ui/UiPrimitives", () => ({ ActionMenuModal: () => null }));

import { Keyboard } from "react-native";
import { createTheme } from "../../theme/tokens";
import { ChatComposer, ComposerAction } from "./ChatComposer";

type StyleRecord = Record<string, unknown>;

const flattenStyle = (style: unknown): StyleRecord[] =>
  (Array.isArray(style) ? style : [style]).filter(
    (item): item is StyleRecord => Boolean(item) && typeof item === "object",
  );

describe("ComposerAction 触控与可访问性", () => {
  it("主操作使用 44×44 实际布局盒，按压仅做透明度反馈", () => {
    const action = ComposerAction({
      label: "发送消息",
      onPress: () => {},
      children: null,
      disabled: false,
    });

    expect(action.props.accessibilityRole).toBe("button");
    expect(action.props.accessibilityLabel).toBe("发送消息");
    expect(action.props.accessibilityState).toEqual({ disabled: false });
    expect(action.props.disabled).toBe(false);

    expect(flattenStyle(action.props.style({ pressed: false }))).toContainEqual(
      expect.objectContaining({ width: 44, height: 44 }),
    );
    expect(flattenStyle(action.props.style({ pressed: true }))).toContainEqual(
      expect.objectContaining({ opacity: 0.72 }),
    );
  });

  it("语音选中态可朗读，禁用时不再给出按压反馈", () => {
    const selected = ComposerAction({
      label: "语音输入",
      onPress: () => {},
      children: null,
      selected: true,
    });
    expect(selected.props.accessibilityState).toEqual({ selected: true });

    const disabled = ComposerAction({
      label: "发送消息",
      onPress: () => {},
      children: null,
      disabled: true,
    });
    expect(disabled.props.accessibilityState).toEqual({ disabled: true });
    expect(disabled.props.disabled).toBe(true);
    expect(
      flattenStyle(disabled.props.style({ pressed: true })).some(
        (item) => item.opacity === 0.72,
      ),
    ).toBe(false);
  });

  it("未声明 disabled / selected 时不生成多余状态", () => {
    const action = ComposerAction({
      label: "停止生成",
      onPress: () => {},
      children: null,
    });

    expect(action.props.accessibilityState).toBeUndefined();
    expect(action.props.disabled).toBeUndefined();
    expect(flattenStyle(action.props.style({ pressed: true }))).toContainEqual(
      expect.objectContaining({ width: 44, height: 44 }),
    );
  });
});

function walkElements(node: unknown, visitor: (el: ReactElement<any>) => void) {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walkElements(child, visitor);
    return;
  }
  const el = node as ReactElement<any>;
  if (el.props) {
    visitor(el);
    if (el.props.children) {
      walkElements(el.props.children, visitor);
    }
  }
}

describe("ChatComposer 能力栏、占位提示与暗黑对比度", () => {
  it("渲染精简占位提示、横向滚动能力标签与固定右侧工具入口", () => {
    const darkTheme = createTheme("dark");
    const tree = ChatComposer({
      theme: darkTheme,
      value: "",
      onChangeText: () => {},
      onSend: () => {},
      onStop: () => {},
      isStreaming: false,
      canSend: false,
      reasoningEnabled: true,
      onToggleReasoning: () => {},
      webSearchEnabled: false,
      onToggleWebSearch: () => {},
      canUseWebSearch: true,
      pythonToolEnabled: true,
      canUsePythonTool: true,
      deepResearchEnabled: false,
      isVisionEnabled: false,
      selectedKbCount: 1,
      selectedSkillsCount: 2,
      onOpenExtensions: () => {},
      pendingImages: [],
      onRemoveImage: () => {},
      onPickCamera: () => {},
      onPickGallery: () => {},
      onPickDocument: () => {},
      isUploadingDoc: false,
      sessionDocuments: [],
      onDetachDocument: () => {},
      replyToMessage: {
        id: 1,
        sessionId: 1,
        role: "assistant",
        content: "历史回复内容",
        clientMessageId: null,
        createdAt: "2026-01-01T00:00:00Z",
      },
      onClearReply: () => {},
      isListeningVoice: false,
      onPressVoice: () => {},
    });

    const placeholders: string[] = [];
    const labels: string[] = [];
    const replyCloseBtns: Array<ReactElement<any>> = [];
    const composerActions: Array<ReactElement<any>> = [];

    walkElements(tree, (el) => {
      if (typeof el.props?.placeholder === "string") {
        placeholders.push(el.props.placeholder);
      }
      if (typeof el.props?.label === "string") {
        labels.push(el.props.label);
      }
      if (el.props?.accessibilityLabel === "取消引用") {
        replyCloseBtns.push(el);
      }
      if (el.type === ComposerAction) {
        composerActions.push(el);
      }
    });

    expect(placeholders).toContain("给 AIChat 发消息…");
    expect(replyCloseBtns).toHaveLength(1);
    expect(flattenStyle(replyCloseBtns[0].props.style)).toContainEqual(
      expect.objectContaining({ width: 44, height: 44 }),
    );

    const attachAction = composerActions.find((el) => el.props.label === "添加图片或文档");
    expect(attachAction).toBeDefined();
    attachAction!.props.onPress();
    expect(Keyboard.dismiss).toHaveBeenCalledTimes(1);

    // Disabled send button uses crisp mutedForeground on surfaceHover (never faint surface on borderStrong)
    const sendAction = composerActions.find((el) => el.props.label === "发送消息");
    expect(sendAction).toBeDefined();
    const sendCircleStyle = flattenStyle(sendAction!.props.children.props.style);
    expect(sendCircleStyle).toContainEqual(
      expect.objectContaining({ backgroundColor: darkTheme.surfaceHover }),
    );
    expect(sendAction!.props.children.props.children.props.color).toBe(darkTheme.mutedForeground);
  });
});
