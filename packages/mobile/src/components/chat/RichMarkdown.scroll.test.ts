import { describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

const mockPlatform = vi.hoisted(() => ({ OS: "android" as "android" | "ios" }));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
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
  Image: () => null,
  Linking: { openURL: vi.fn() },
  Platform: mockPlatform,
  Pressable: () => null,
  ScrollView: () => null,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: () => null,
  View: () => null,
}));
vi.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
vi.mock("expo-clipboard", () => ({ setStringAsync: vi.fn() }));
vi.mock("../../native/haptics", () => ({ lightTap: vi.fn(), successTap: vi.fn() }));
// 选中色助手所在的模块会拉起原生安全区组件，测试环境需整体替换（与其它 UI 测试一致）。
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));

import { Image, Pressable, ScrollView, Text, View } from "react-native";
import { createTheme } from "../../theme/tokens";
import { RichMarkdown } from "./RichMarkdown";

const HOST_COMPONENTS = new Set<unknown>([Image, Pressable, ScrollView, Text, View]);

function expandTree(node: unknown): unknown {
  if (!node || typeof node !== "object") return node;
  if (Array.isArray(node)) {
    return node.map((child) => expandTree(child));
  }
  const el = node as ReactElement<any>;
  if (typeof el.type === "function" && !HOST_COMPONENTS.has(el.type)) {
    return expandTree((el.type as (props: any) => unknown)(el.props));
  }
  if (el.props && "children" in el.props) {
    return {
      ...el,
      props: {
        ...el.props,
        children: expandTree(el.props.children),
      },
    };
  }
  return el;
}

function collectElements(node: unknown, predicate: (el: ReactElement<any>) => boolean): Array<ReactElement<any>> {
  const results: Array<ReactElement<any>> = [];
  const visit = (cur: unknown) => {
    if (!cur || typeof cur !== "object") return;
    if (Array.isArray(cur)) {
      for (const child of cur) visit(child);
      return;
    }
    const el = cur as ReactElement<any>;
    if (predicate(el)) {
      results.push(el);
    }
    if (el.props && "children" in el.props) {
      visit(el.props.children);
    }
  };
  visit(node);
  return results;
}

function renderExpandedBlocks(markdown: string) {
  const theme = createTheme("light");
  const root = RichMarkdown({ text: markdown, theme });
  const rawBlocks = collectElements(
    root,
    (el) =>
      typeof el.type === "function" &&
      el.type.name === "MarkdownBlockView",
  ).map((blockEl) => (blockEl.type as (props: any) => ReactElement<any>)(blockEl.props));

  return rawBlocks.map((el) => ({
    componentName: typeof el.type === "function" ? el.type.name : String(el.type),
    tree: expandTree(el),
  }));
}

const SAMPLE_MARKDOWN = [
  "| 列一 | 列二 | 列三 |",
  "| --- | --- | --- |",
  "| 值A | 值B | 值C |",
  "",
  "```ts",
  "const value = 42;",
  "```",
  "",
  "$$",
  "\\frac{1}{2} + \\alpha",
  "$$",
].join("\n");

describe("RichMarkdown 横向滚动手势锁与表格选中控制", () => {
  it("表格、代码块、公式块的 iOS 横向 ScrollView 配置方向锁与防纵向回弹属性", () => {
    mockPlatform.OS = "ios";
    const blocks = renderExpandedBlocks(SAMPLE_MARKDOWN);

    const tableBlock = blocks.find((b) => b.componentName === "MarkdownTableView");
    const codeBlock = blocks.find((b) => b.componentName === "CodeBlockCard");
    const mathBlock = blocks.find((b) => b.componentName === "MathBlockCard");

    expect(tableBlock).toBeDefined();
    expect(codeBlock).toBeDefined();
    expect(mathBlock).toBeDefined();

    for (const block of [tableBlock!, codeBlock!, mathBlock!]) {
      const scrollViews = collectElements(block.tree, (el) => el.type === ScrollView);
      expect(scrollViews).toHaveLength(1);
      expect(scrollViews[0].props).toEqual(
        expect.objectContaining({
          horizontal: true,
          nestedScrollEnabled: true,
          directionalLockEnabled: true,
          alwaysBounceVertical: false,
          showsVerticalScrollIndicator: false,
          showsHorizontalScrollIndicator: true,
          scrollsToTop: false,
        }),
      );
    }

    const tableScrollView = collectElements(tableBlock!.tree, (el) => el.type === ScrollView)[0];
    expect(tableScrollView.props.nativeID).toBeUndefined();
  });

  it("仅 Android 表格启用原生锁轴，表头与单元格在双端均可选中", () => {
    const tableMarkdown = [
      "| Header 1 | Header 2 |",
      "| --- | --- |",
      "| Cell 1 | Cell 2 |",
    ].join("\n");

    mockPlatform.OS = "android";
    const androidTable = renderExpandedBlocks(tableMarkdown).find(
      (b) => b.componentName === "MarkdownTableView",
    );
    const tableScroll = collectElements(androidTable!.tree, (el) => el.type === ScrollView)[0];
    expect(tableScroll.props).toMatchObject({ nativeID: "aichat-markdown-table-scroll", overScrollMode: "never" });
    for (const block of renderExpandedBlocks(SAMPLE_MARKDOWN).filter((b) =>
      b.componentName === "CodeBlockCard" || b.componentName === "MathBlockCard"
    )) {
      expect(collectElements(block.tree, (el) => el.type === ScrollView)[0].props.nativeID).toBeUndefined();
    }
    const androidTexts = collectElements(
      androidTable!.tree,
      (el) => el.type === Text && "selectable" in (el.props ?? {}),
    );
    expect(androidTexts).toHaveLength(4);
    for (const textEl of androidTexts) {
      expect(textEl.props.selectable).toBe(true);
    }

    mockPlatform.OS = "ios";
    const iosTable = renderExpandedBlocks(tableMarkdown).find(
      (b) => b.componentName === "MarkdownTableView",
    );
    const iosTexts = collectElements(
      iosTable!.tree,
      (el) => el.type === Text && "selectable" in (el.props ?? {}),
    );
    expect(iosTexts).toHaveLength(4);
    for (const textEl of iosTexts) {
      expect(textEl.props.selectable).toBe(true);
    }
  });
});
