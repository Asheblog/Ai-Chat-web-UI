import { describe, expect, it, vi } from "vitest";

vi.mock("react-native", () => ({
  ActivityIndicator: () => null,
  Keyboard: { dismiss: vi.fn() },
  KeyboardAvoidingView: () => null,
  Modal: () => null,
  Platform: { OS: "android" },
  Pressable: () => null,
  ScrollView: () => null,
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  Text: () => null,
  TextInput: () => null,
  View: () => null,
}));
vi.mock("@expo/vector-icons", () => ({ MaterialCommunityIcons: () => null }));
vi.mock("react-native-safe-area-context", () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 24, left: 0, right: 0 }),
}));

import { Modal, Pressable, Text, View } from "react-native";

import { createTheme } from "../../theme/tokens";
import { KeyboardAvoidingContainer } from "./KeyboardAvoidingContainer";
import {
  ActionMenuModal,
  BottomSheetModal,
  CapsuleSwitch,
  SegmentedControl,
  SwitchRow,
} from "./UiPrimitives";

const lightTheme = createTheme("light", null);
const darkTheme = createTheme("dark", null);

type ElementNode = {
  type: unknown;
  props: Record<string, unknown>;
};

function findNodes(
  node: unknown,
  predicate: (el: ElementNode) => boolean,
): ElementNode[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) {
    return node.flatMap((child) => findNodes(child, predicate));
  }
  const el = node as ElementNode;
  const matches = predicate(el) ? [el] : [];
  const children = el.props?.children;
  return matches.concat(findNodes(children, predicate));
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  return typeof style === "object" ? (style as Record<string, unknown>) : {};
}

function renderSwitchRow(overrides: {
  title?: string;
  subtitle?: string;
  value?: boolean;
  disabled?: boolean;
} = {}) {
  return SwitchRow({
    title: overrides.title ?? "深度思考",
    subtitle: overrides.subtitle ?? "启用模型思维链并展示 CoT 时间轴",
    value: overrides.value ?? true,
    disabled: overrides.disabled ?? false,
    onValueChange: () => {},
    theme: lightTheme,
  });
}

describe("SwitchRow 可访问语义", () => {
  it("整行作为 switch 暴露，带标题、说明与开启状态", () => {
    const row = renderSwitchRow();
    expect(row.props.accessibilityRole).toBe("switch");
    expect(row.props.accessibilityLabel).toBe("深度思考");
    expect(row.props.accessibilityHint).toBe("启用模型思维链并展示 CoT 时间轴");
    expect(row.props.accessibilityState).toEqual({ checked: true, disabled: false });
  });

  it("关闭与禁用状态都能被朗读", () => {
    const row = renderSwitchRow({ value: false, disabled: true });
    expect(row.props.accessibilityState).toEqual({ checked: false, disabled: true });
  });

  it("内层 CapsuleSwitch 不单独暴露，避免重复朗读与双触发", () => {
    const row = renderSwitchRow();
    const children = row.props.children as ElementNode[];
    const innerSwitch = children.find((child) => child.type === CapsuleSwitch);
    expect(innerSwitch).toBeTruthy();
    expect(innerSwitch?.props.accessible).toBe(false);
    expect(innerSwitch?.props.pointerEvents).toBe("none");
    expect(innerSwitch?.props.importantForAccessibility).toBe("no-hide-descendants");
  });

  it("按下整行时给出背景反馈，禁用后不再变化", () => {
    const row = renderSwitchRow();
    const style = row.props.style as (state: { pressed: boolean }) => unknown;
    expect(flattenStyle(style({ pressed: true })).backgroundColor).toBe(lightTheme.surfaceHover);
    expect(flattenStyle(style({ pressed: false })).backgroundColor).toBe(lightTheme.surface);

    const disabledRow = renderSwitchRow({ disabled: true });
    const disabledStyle = disabledRow.props.style as (state: { pressed: boolean }) => unknown;
    expect(flattenStyle(disabledStyle({ pressed: true })).backgroundColor).toBe(lightTheme.surface);
  });

  it("没有说明文字时不留下空提示", () => {
    const row = SwitchRow({
      title: "深度思考",
      value: false,
      onValueChange: () => {},
      theme: lightTheme,
    });
    expect(row.props.accessibilityHint).toBeUndefined();
  });
});

describe("CapsuleSwitch 胶囊开关渲染", () => {
  it("浅色与深色模式下均使用 token 化滑块并保持清晰轨道对比度", () => {
    const lightOn = CapsuleSwitch({ value: true, theme: lightTheme });
    const lightOff = CapsuleSwitch({ value: false, theme: lightTheme });
    const darkOn = CapsuleSwitch({ value: true, theme: darkTheme });
    const darkOff = CapsuleSwitch({ value: false, theme: darkTheme });

    expect(flattenStyle(lightOn.props.style)).toMatchObject({
      width: 44,
      height: 24,
      borderRadius: 12,
      backgroundColor: lightTheme.primary,
      alignItems: "flex-end",
    });
    expect(flattenStyle(lightOff.props.style)).toMatchObject({
      alignItems: "flex-start",
      backgroundColor: lightTheme.switchTrackOff,
    });
    expect(flattenStyle(darkOn.props.style)).toMatchObject({
      backgroundColor: darkTheme.primary,
      alignItems: "flex-end",
    });
    expect(flattenStyle(darkOff.props.style)).toMatchObject({
      backgroundColor: darkTheme.switchTrackOff,
      alignItems: "flex-start",
    });

    const darkOffThumb = darkOff.props.children as ElementNode;
    expect(flattenStyle(darkOffThumb.props.style)).toMatchObject({
      width: 20,
      height: 20,
      borderRadius: 10,
      backgroundColor: darkTheme.switchThumb,
    });
  });
});

describe("SegmentedControl 排版约束", () => {
  it("5 选项文字保持单行且限制字体缩放倍数", () => {
    const tree = SegmentedControl({
      options: [
        { value: "none", label: "关闭" },
        { value: "low", label: "低" },
        { value: "medium", label: "标准" },
        { value: "high", label: "高" },
        { value: "xhigh", label: "极高" },
      ],
      value: "medium",
      onChange: () => {},
      theme: lightTheme,
    });
    const labels = findNodes(tree, (el) => el.type === Text);
    expect(labels).toHaveLength(5);
    for (const label of labels) {
      expect(label.props.numberOfLines).toBe(1);
      expect(label.props.adjustsFontSizeToFit).toBe(true);
      expect(label.props.maxFontSizeMultiplier).toBe(1.15);
    }
  });
});

describe("BottomSheetModal 与 ActionMenuModal 底部安全区与键盘", () => {
  it("BottomSheetModal 使用 KeyboardAvoidingContainer 并注入底部安全区留白", () => {
    const tree = BottomSheetModal({
      visible: true,
      title: "测试面板",
      onClose: () => {},
      theme: lightTheme,
      children: null,
    });
    const kavNodes = findNodes(tree, (el) => el.type === KeyboardAvoidingContainer);
    expect(kavNodes).toHaveLength(1);
    expect(kavNodes[0]?.props.behavior).toBe("padding");

    // 弹层显式铺满系统栏，避免 dialog 的 fitsSystemWindows 与 insets 叠加。
    const modalNodes = findNodes(tree, (el) => el.type === Modal);
    expect(modalNodes).toHaveLength(1);
    expect(modalNodes[0]?.props.statusBarTranslucent).toBe(true);
    expect(modalNodes[0]?.props.navigationBarTranslucent).toBe(true);

    const sheetContainers = findNodes(
      tree,
      (el) => el.type === View && flattenStyle(el.props.style).borderTopLeftRadius === 22,
    );
    expect(sheetContainers).toHaveLength(1);
    expect(flattenStyle(sheetContainers[0]?.props.style).paddingBottom).toBe(32);
  });

  it("ActionMenuModal 提供底部安全区留白、可换行标签与独立取消按钮", () => {
    const onClose = vi.fn();
    const tree = ActionMenuModal({
      visible: true,
      title: "会话操作",
      items: [
        { id: "rename", label: "重命名会话", icon: "pencil-outline", onPress: () => {} },
      ],
      onClose,
      theme: darkTheme,
    });

    const sheetNodes = findNodes(
      tree,
      (el) => el.type === View && flattenStyle(el.props.style).borderTopLeftRadius === 20,
    );
    expect(sheetNodes).toHaveLength(1);
    expect(flattenStyle(sheetNodes[0]?.props.style).paddingBottom).toBe(28);

    const cancelBtns = findNodes(
      tree,
      (el) => el.type === Pressable && el.props.accessibilityLabel === "取消",
    );
    expect(cancelBtns).toHaveLength(1);

    const modalNodes = findNodes(tree, (el) => el.type === Modal);
    expect(modalNodes).toHaveLength(1);
    expect(modalNodes[0]?.props.statusBarTranslucent).toBe(true);
    expect(modalNodes[0]?.props.navigationBarTranslucent).toBe(true);
  });
});
