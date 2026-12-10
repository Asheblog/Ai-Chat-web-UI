import type { ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useEffect: vi.fn(),
    useMemo: <T>(factory: () => T) => factory(),
    useRef: <T>(initial: T) => ({ current: initial }),
    useState: <T>(initial: T | (() => T)) => [
      typeof initial === "function" ? (initial as () => T)() : initial,
      vi.fn(),
    ],
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Image: "Image",
  Keyboard: { dismiss: vi.fn() },
  Linking: { openURL: vi.fn() },
  Modal: "Modal",
  Platform: {
    OS: "android",
    select: <T>(options: { ios?: T; android?: T; default?: T }) =>
      options.android ?? options.default,
  },
  Pressable: "Pressable",
  ScrollView: "ScrollView",
  Share: { share: vi.fn() },
  StyleSheet: { create: (styles: unknown) => styles, absoluteFill: {}, hairlineWidth: 1 },
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
}));
vi.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 }),
}));
vi.mock("../native/haptics", () => ({ lightTap: vi.fn(), successTap: vi.fn() }));
vi.mock("../components/chat/ResearchPlanApprovalCard", () => ({
  ResearchPlanApprovalCard: () => null,
}));
vi.mock("../components/chat/RichMarkdown", () => ({ RichMarkdown: () => null }));
// ActionMenuModal / TextSelectionModal 用函数 mock 保留 props，便于断言菜单项与正文。
vi.mock("../components/ui/UiPrimitives", () => ({
  ActionMenuModal: (props: Record<string, unknown>) => ({ type: "ActionMenuModal", props }),
  Button: (props: Record<string, unknown>) => ({ type: "Button", props }),
  IconButton: (props: Record<string, unknown>) => ({ type: "IconButton", props }),
}));
vi.mock("../components/chat/TextSelectionModal", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../components/chat/TextSelectionModal")>();
  return {
    ...actual,
    TextSelectionModal: (props: Record<string, unknown>) => ({ type: "TextSelectionModal", props }),
  };
});

import { createTheme } from "../theme/tokens";
import { MessageBubble } from "./MessageBubble";

type ElementLike = { type: unknown; props: Record<string, any> };

// mock 出来的内部组件（ActionMenuModal / TextSelectionModal 等）需要展开成 props 树再断言。
const HOST_TYPES = new Set<unknown>([
  "ActivityIndicator",
  "Image",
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

function renderBubble(role: "user" | "assistant", overrides: Record<string, unknown> = {}) {
  return MessageBubble({
    message: {
      id: 7,
      sessionId: 1,
      role,
      content: "需要被选中的正文",
      clientMessageId: null,
      createdAt: "2026-01-01T00:00:00Z",
    },
    endpoint: "https://chat.example.com",
    theme: lightTheme,
    ...overrides,
  }) as unknown as ReactElement;
}

describe("MessageBubble 部分文字选择", () => {
  it.each(["user", "assistant"] as const)(
    "%s 气泡外层不再用长按 Pressable 包裹正文",
    (role) => {
      const tree = renderBubble(role);
      const longPressable = findElements(
        tree,
        (el) => el.type === "Pressable" && typeof el.props.onLongPress === "function",
      );
      expect(longPressable).toHaveLength(0);
      // 也不能靠 delayLongPress 留下长按手势。
      expect(
        findElements(tree, (el) => el.type === "Pressable" && "delayLongPress" in el.props),
      ).toHaveLength(0);
    },
  );

  it("用户气泡正文 Text 可选中并带平台选区高亮色", () => {
    const tree = renderBubble("user");
    const selectableTexts = findElements(
      tree,
      (el) => el.type === "Text" && el.props.selectable === true,
    );
    expect(selectableTexts).toHaveLength(1);
    expect(selectableTexts[0]!.props.children).toBe("需要被选中的正文");
    // Platform.OS = android → 品牌色转半透明 rgba。
    expect(selectableTexts[0]!.props.selectionColor).toBe("rgba(15, 118, 110, 0.25)");
  });

  it("深色主题下选区高亮跟随主题切换", () => {
    const tree = renderBubble("user", { theme: darkTheme });
    const text = findElements(tree, (el) => el.type === "Text" && el.props.selectable === true)[0];
    expect(text!.props.selectionColor).toBe("rgba(54, 211, 196, 0.38)");
  });

  it.each(["user", "assistant"] as const)(
    "%s 气泡暴露「选择部分文字」按钮并打开选择面板",
    (role) => {
      const tree = renderBubble(role);

      const selectButtons = findElements(
        tree,
        (el) => el.type === "Pressable" && el.props.accessibilityLabel === "选择部分文字",
      );
      expect(selectButtons).toHaveLength(1);
      expect(selectButtons[0]!.props.accessibilityRole).toBe("button");

      // 面板默认关闭，正文来自 extractSelectableMessageText。
      const modals = findElements(tree, (el) => el.type === "TextSelectionModal");
      expect(modals).toHaveLength(1);
      expect(modals[0]!.props.text).toBe("需要被选中的正文");
      expect(modals[0]!.props.visible).toBe(false);
      expect(modals[0]!.props.title).toBe(
        role === "user" ? "选择用户消息文字" : "选择消息文字",
      );

      // 点击后打开面板（setSelectTextOpen 的 mock 会被调用）。
      selectButtons[0]!.props.onPress();
    },
  );

  it.each(["user", "assistant"] as const)(
    "%s 气泡的 ActionMenuModal 提供「选择部分文字」菜单项",
    (role) => {
      const tree = renderBubble(role);
      const menus = findElements(tree, (el) => el.type === "ActionMenuModal");
      expect(menus).toHaveLength(1);

      const items = menus[0]!.props.items as Array<{ id: string; label: string; icon: string }>;
      const selectItem = items.find((item) => item.id === "select-text");
      expect(selectItem).toBeDefined();
      expect(selectItem!.label).toBe("选择部分文字");
      expect(selectItem!.icon).toBe("select");

      // 菜单项紧跟「复制消息内容」之后。
      const copyIndex = items.findIndex((item) => item.id === "copy");
      expect(items[copyIndex + 1]!.id).toBe("select-text");
    },
  );

  it("富消息只有 richPayload 正文时也能选择与复制", () => {
    const tree = renderBubble("assistant", {
      message: {
        id: 9,
        sessionId: 1,
        role: "assistant",
        content: "",
        clientMessageId: null,
        createdAt: "2026-01-01T00:00:00Z",
        richPayload: {
          layout: "stack",
          parts: [
            { type: "text", text: "富文本第一段", format: "markdown" },
            { type: "text", text: "富文本第二段", format: "markdown" },
          ],
        },
      },
    });

    const modal = findElements(tree, (el) => el.type === "TextSelectionModal")[0];
    expect(modal!.props.text).toBe("富文本第一段\n\n富文本第二段");
    expect(
      findElements(
        tree,
        (el) => el.type === "Pressable" && el.props.accessibilityLabel === "选择部分文字",
      ),
    ).toHaveLength(1);
  });

  it("没有任何正文时不渲染选择面板、选择按钮与选择菜单项", () => {
    const tree = renderBubble("assistant", {
      message: {
        id: 11,
        sessionId: 1,
        role: "assistant",
        content: "",
        clientMessageId: null,
        createdAt: "2026-01-01T00:00:00Z",
      },
    });

    expect(findElements(tree, (el) => el.type === "TextSelectionModal")).toHaveLength(0);
    expect(
      findElements(
        tree,
        (el) => el.type === "Pressable" && el.props.accessibilityLabel === "选择部分文字",
      ),
    ).toHaveLength(0);
    const items = findElements(tree, (el) => el.type === "ActionMenuModal")[0]!.props
      .items as Array<{ id: string }>;
    expect(items.some((item) => item.id === "select-text")).toBe(false);
  });

  it("错误提示条也可选中复制", () => {
    const tree = renderBubble("assistant", {
      message: {
        id: 12,
        sessionId: 1,
        role: "assistant",
        content: "部分正文",
        clientMessageId: null,
        createdAt: "2026-01-01T00:00:00Z",
        streamError: "请求被中断，请重试",
      },
    });

    const errorText = findElements(
      tree,
      (el) => el.type === "Text" && el.props.children === "请求被中断，请重试",
    );
    expect(errorText).toHaveLength(1);
    expect(errorText[0]!.props.selectable).toBe(true);
    expect(errorText[0]!.props.selectionColor).toBe("rgba(15, 118, 110, 0.25)");
  });
});
