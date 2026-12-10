import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

const mockPlatform = vi.hoisted(() => ({ OS: "ios" as "ios" | "android" }));
// 记录组件内部 state，让测试能模拟「用户真的选中了一段文字」。
const mockState = vi.hoisted(() => ({ queue: [] as unknown[] }));

// 组件是直接当纯函数调用的（仓库既有 UI 测试约定），因此把 hook 替换成同步可预测的实现。
// `mockState.queue` 里预置的值按 useState 调用顺序注入，用来模拟「已有选区 / 已复制」等状态。
vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useEffect: vi.fn(),
    useRef: <T>(initial: T) => ({ current: initial }),
    useState: <T>(initial: T | (() => T)) => {
      const fallback = () => (typeof initial === "function" ? (initial as () => T)() : initial);
      const value = mockState.queue.length > 0 ? (mockState.queue.shift() as T) : fallback();
      return [value, vi.fn()];
    },
  };
});

vi.mock("react-native", () => ({
  Keyboard: { dismiss: vi.fn() },
  Modal: "Modal",
  Platform: mockPlatform,
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
}));
vi.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 20, left: 0, right: 0 }),
}));
vi.mock("../../native/haptics", () => ({ successTap: vi.fn() }));
vi.mock("../ui/UiPrimitives", () => ({
  Button: (props: Record<string, unknown>) => ({ type: "Button", props }),
  IconButton: (props: Record<string, unknown>) => ({ type: "IconButton", props }),
}));

import * as Clipboard from "expo-clipboard";
import { createTheme } from "../../theme/tokens";
import { successTap } from "../../native/haptics";
import {
  extractSelectableMessageText,
  extractSelectedText,
  normalizeSelectionRange,
  resolveSelectionColor,
  TextSelectionModal,
} from "./TextSelectionModal";

type ElementLike = { type: unknown; props: Record<string, any> };

// UiPrimitives 的 mock 是函数组件，需要展开成 host 元素后再断言。
const HOST_TYPES = new Set<unknown>([
  "Modal",
  "Pressable",
  "ScrollView",
  "Text",
  "TextInput",
  "View",
]);

function walk(node: unknown, visitor: (el: ElementLike) => void): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visitor);
    return;
  }
  const el = node as ElementLike;
  if (!el.props) return;
  visitor(el);
  if (typeof el.type === "function" && !HOST_TYPES.has(el.type)) {
    walk((el.type as (props: any) => unknown)(el.props), visitor);
    return;
  }
  if (el.props.children !== undefined) walk(el.props.children, visitor);
}

function findElements(node: unknown, predicate: (el: ElementLike) => boolean): ElementLike[] {
  const results: ElementLike[] = [];
  walk(node, (el) => {
    if (predicate(el)) results.push(el);
  });
  return results;
}

const lightTheme = createTheme("light", null);
const darkTheme = createTheme("dark", null);

function renderModal(overrides: Partial<Parameters<typeof TextSelectionModal>[0]> = {}) {
  return TextSelectionModal({
    visible: true,
    text: "第一行\n第二行",
    title: "选择消息文字",
    theme: lightTheme,
    onClose: () => {},
    ...overrides,
  }) as unknown as ReactElement;
}

describe("extractSelectableMessageText", () => {
  it("纯 content 消息直接返回归一化后的正文", () => {
    expect(extractSelectableMessageText({ content: "你好，世界", richPayload: null })).toBe(
      "你好，世界",
    );
    // 结构化 content 走 contentToText 归一化。
    expect(
      extractSelectableMessageText({
        content: { text: "结构化正文" } as unknown as string,
        richPayload: null,
      }),
    ).toBe("结构化正文");
  });

  it("content 为空时回退拼接 richPayload 的 text part", () => {
    expect(
      extractSelectableMessageText({
        content: "   ",
        richPayload: {
          layout: "stack",
          parts: [
            { type: "text", text: "  第一段  ", format: "markdown" },
            { type: "image", url: "/a.png", source: "generated" },
            { type: "text", text: "第二段", format: "markdown" },
            { type: "text", text: "   ", format: "markdown" },
          ],
        },
      }),
    ).toBe("  第一段  \n\n第二段");
  });

  it("保留 text part 的首尾空白与代码缩进", () => {
    expect(
      extractSelectableMessageText({
        content: "   ",
        richPayload: {
          layout: "stack",
          parts: [
            {
              type: "text",
              text: "```ts\n  const value = 1;\n```\n",
              format: "markdown",
            },
          ],
        },
      }),
    ).toBe("```ts\n  const value = 1;\n```\n");
  });

  it("既无正文也无富文本时返回空串", () => {
    expect(extractSelectableMessageText({ content: "", richPayload: null })).toBe("");
    expect(
      extractSelectableMessageText({
        content: "",
        richPayload: { layout: "stack", parts: [{ type: "image", url: "/a.png", source: "generated" }] },
      }),
    ).toBe("");
  });
});

describe("normalizeSelectionRange / extractSelectedText", () => {
  it("正常区间原样保留", () => {
    expect(normalizeSelectionRange({ start: 2, end: 5 }, 10)).toEqual({ start: 2, end: 5 });
    expect(extractSelectedText("0123456789", { start: 2, end: 5 })).toBe("234");
  });

  it("反向选区自动交换首尾", () => {
    expect(normalizeSelectionRange({ start: 7, end: 3 }, 10)).toEqual({ start: 3, end: 7 });
    expect(extractSelectedText("0123456789", { start: 7, end: 3 })).toBe("3456");
  });

  it("越界与非法值被夹到 [0, textLength]", () => {
    expect(normalizeSelectionRange({ start: -5, end: 99 }, 10)).toEqual({ start: 0, end: 10 });
    expect(normalizeSelectionRange({ start: Number.NaN, end: Number.POSITIVE_INFINITY }, 10)).toEqual(
      { start: 0, end: 10 },
    );
    expect(normalizeSelectionRange(null, 4)).toEqual({ start: 0, end: 0 });
    expect(normalizeSelectionRange(undefined, 4)).toEqual({ start: 0, end: 0 });
    expect(extractSelectedText("abc", { start: -2, end: 100 })).toBe("abc");
  });

  it("空区间不产出任何文字", () => {
    expect(extractSelectedText("abcdef", { start: 3, end: 3 })).toBe("");
    expect(extractSelectedText("abcdef", { start: 0, end: 0 })).toBe("");
  });
});

describe("resolveSelectionColor", () => {
  it("iOS 直接用品牌主色（系统自己绘制选区）", () => {
    expect(resolveSelectionColor(lightTheme, "ios")).toBe(lightTheme.primary);
    expect(resolveSelectionColor(darkTheme, "ios")).toBe(darkTheme.primary);
    expect(resolveSelectionColor(lightTheme)).toBe(lightTheme.primary);
  });

  it("Android 把 6 位品牌色转成半透明 rgba，深浅色透明度不同", () => {
    // 浅色主题 #0F766E → rgba(15, 118, 110, 0.25)
    expect(resolveSelectionColor(lightTheme, "android")).toBe("rgba(15, 118, 110, 0.25)");
    // 深色主题 #36D3C4 → rgba(54, 211, 196, 0.38)
    expect(resolveSelectionColor(darkTheme, "android")).toBe("rgba(54, 211, 196, 0.38)");
  });

  it("非法主色回退到 primarySurface，不产出坏色值", () => {
    const custom = { ...lightTheme, primary: "rgb(15,118,110)" };
    expect(resolveSelectionColor(custom, "android")).toBe(lightTheme.primarySurface);
    expect(resolveSelectionColor({ ...lightTheme, primary: "#abc" }, "android")).toBe(
      lightTheme.primarySurface,
    );
    expect(resolveSelectionColor({ ...lightTheme, primary: "" }, "android")).toBe(
      lightTheme.primarySurface,
    );
  });
});

describe("TextSelectionModal 平台分支", () => {
  it("iOS 渲染只读多行 TextInput，且不套外层 ScrollView", () => {
    mockPlatform.OS = "ios";
    const tree = renderModal();

    const inputs = findElements(tree, (el) => el.type === "TextInput");
    expect(inputs).toHaveLength(1);
    const input = inputs[0]!;
    expect(input.props).toMatchObject({
      accessibilityLabel: "可选择的消息正文",
      autoCorrect: false,
      contextMenuHidden: false,
      editable: false,
      multiline: true,
      scrollEnabled: true,
      selectTextOnFocus: false,
      showSoftInputOnFocus: false,
      spellCheck: false,
      textAlignVertical: "top",
      value: "第一行\n第二行",
    });
    expect(input.props.selectionColor).toBe(lightTheme.primary);
    expect(typeof input.props.onSelectionChange).toBe("function");
    expect(findElements(tree, (el) => el.type === "ScrollView")).toHaveLength(0);
  });

  it("iOS 选中文字后底部出现「复制选中内容」与「复制全文」，并用选区高亮状态", () => {
    mockPlatform.OS = "ios";
    // useState 注入：selection = { start: 0, end: 7 }（"第一行\n第二" 共 7 个字符），copiedKind = null。
    mockState.queue = [{ start: 0, end: 7 }, null];
    const tree = renderModal();

    expect(findElements(tree, (el) => el.type === "Text").map((el) => el.props.children)).toContain(
      "已选择 7 个字符",
    );

    const buttons = findElements(tree, (el) => el.type === "Button");
    expect(buttons.map((el) => el.props.label)).toEqual(["复制选中内容", "复制全文"]);
    expect(buttons[0]!.props.variant).toBe("primary");
    expect(buttons[1]!.props.variant).toBe("secondary");
  });

  it("Android 无选区时不显示「复制选中内容」，副标题固定为操作提示", () => {
    mockPlatform.OS = "android";
    const tree = renderModal();

    const buttons = findElements(tree, (el) => el.type === "Button");
    expect(buttons.map((el) => el.props.label)).toEqual(["复制全文"]);
    const contents = findElements(tree, (el) => el.type === "Text").map(
      (el) => el.props.children,
    );
    expect(contents).toContain("长按文字选择，使用系统「复制」；也可复制全文");
    expect(contents).not.toContain("已选择 0 个字符");
  });

  it("Android 渲染 ScrollView + 可选中 Text，且没有 TextInput", () => {
    mockPlatform.OS = "android";
    const tree = renderModal({ theme: darkTheme });

    expect(findElements(tree, (el) => el.type === "TextInput")).toHaveLength(0);
    const scrolls = findElements(tree, (el) => el.type === "ScrollView");
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0]!.props.keyboardShouldPersistTaps).toBe("handled");
    expect(scrolls[0]!.props.contentContainerStyle).toBeTruthy();

    const selectableTexts = findElements(
      tree,
      (el) => el.type === "Text" && el.props.selectable === true,
    );
    expect(selectableTexts).toHaveLength(1);
    expect(selectableTexts[0]!.props.children).toBe("第一行\n第二行");
    expect(selectableTexts[0]!.props.selectionColor).toBe("rgba(54, 211, 196, 0.38)");
  });

  it("头部展示标题、状态副标题与关闭按钮", () => {
    mockPlatform.OS = "android";
    const onClose = vi.fn();
    const tree = renderModal({ onClose });

    const texts = findElements(tree, (el) => el.type === "Text");
    const contents = texts.map((el) => el.props.children);
    expect(contents).toContain("选择消息文字");
    expect(contents).toContain("长按文字选择，使用系统「复制」；也可复制全文");

    const closeButtons = findElements(
      tree,
      (el) => el.type === "IconButton" && el.props.label === "关闭面板",
    );
    expect(closeButtons).toHaveLength(1);
    expect(closeButtons[0]!.props.icon).toBe("close");
    expect(closeButtons[0]!.props.size).toBe(18);
    expect(closeButtons[0]!.props.theme).toBe(lightTheme);

    const backdrops = findElements(
      tree,
      (el) => el.type === "Pressable" && typeof el.props.onPress === "function",
    );
    expect(backdrops.length).toBeGreaterThan(0);
  });

  it("默认标题为「选择文字」，底部主操作是「复制全文」", () => {
    mockPlatform.OS = "android";
    const tree = renderModal({ title: undefined });

    expect(findElements(tree, (el) => el.type === "Text").map((el) => el.props.children)).toContain(
      "选择文字",
    );
    const buttons = findElements(tree, (el) => el.type === "Button");
    const labels = buttons.map((el) => el.props.label);
    expect(labels).toEqual(["复制全文"]);
    expect(buttons[0]!.props.variant).toBe("primary");
  });

  it("点击「复制全文」写入剪贴板并触发成功反馈；点「复制选中内容」只复制选区", async () => {
    mockPlatform.OS = "ios";
    mockState.queue = [{ start: 0, end: 3 }, null];
    const tree = renderModal();
    const buttons = findElements(tree, (el) => el.type === "Button");

    await buttons[0]!.props.onPress();
    expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith("第一行");
    expect(successTap).toHaveBeenCalled();

    await buttons[1]!.props.onPress();
    expect(Clipboard.setStringAsync).toHaveBeenLastCalledWith("第一行\n第二行");
  });

  it("已复制状态下按钮文案切换为完成提示", () => {
    mockPlatform.OS = "ios";
    mockState.queue = [{ start: 0, end: 3 }, "selection"];
    expect(
      findElements(renderModal(), (el) => el.type === "Button").map((el) => el.props.label),
    ).toEqual(["已复制选中", "复制全文"]);

    mockState.queue = [{ start: 0, end: 0 }, "all"];
    expect(
      findElements(renderModal(), (el) => el.type === "Button").map((el) => el.props.label),
    ).toEqual(["已复制全文"]);
  });
});
