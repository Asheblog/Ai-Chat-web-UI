import { beforeEach, describe, expect, it, vi } from "vitest";
import type { KeyboardMetrics } from "react-native";

const h = vi.hoisted(() => ({
  os: "android" as "android" | "ios",
  metrics: undefined as KeyboardMetrics | undefined,
  listeners: new Map<string, (event: { endCoordinates: KeyboardMetrics }) => void>(),
  effects: new Map<number, { deps: readonly unknown[]; cleanup?: () => void }>(),
  pending: [] as Array<() => void>,
  state: [] as unknown[],
  cursor: 0,
  ref: { current: { measureInWindow: vi.fn() } },
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  function effect(run: () => void | (() => void), deps: readonly unknown[]) {
    const i = h.cursor++;
    const previous = h.effects.get(i);
    if (previous && deps.every((dep, j) => Object.is(dep, previous.deps[j]))) return;
    h.pending.push(() => {
      previous?.cleanup?.();
      const cleanup = run();
      h.effects.set(i, { deps, cleanup: cleanup || undefined });
    });
  }
  return {
    ...actual,
    useCallback: <T>(callback: T) => callback,
    useEffect: effect,
    useLayoutEffect: effect,
    useRef: () => h.ref,
    useState: <T>(initial: T | (() => T)) => {
      const i = h.cursor++;
      if (!(i in h.state)) {
        h.state[i] = typeof initial === "function" ? (initial as () => T)() : initial;
      }
      return [h.state[i], (next: T) => { h.state[i] = next; }];
    },
  };
});

vi.mock("react-native", () => ({
  Keyboard: {
    metrics: () => h.metrics,
    addListener: (name: string, listener: (event: { endCoordinates: KeyboardMetrics }) => void) => {
      h.listeners.set(name, listener);
      return { remove: () => h.listeners.delete(name) };
    },
  },
  KeyboardAvoidingView: () => null,
  Platform: { get OS() { return h.os; } },
  View: () => null,
}));

import { KeyboardAvoidingView, View, type LayoutChangeEvent } from "react-native";
import {
  KeyboardAvoidingContainer,
  computeAndroidKeyboardPadding,
  useKeyboardVisibility,
} from "./KeyboardAvoidingContainer";

beforeEach(() => {
  for (const effect of h.effects.values()) effect.cleanup?.();
  h.effects.clear();
  h.state.length = 0;
  h.metrics = undefined;
  h.os = "android";
  expect(h.listeners.size).toBe(0);
  setWindowBottom(752);
});

function render<T>(component: () => T): T {
  h.cursor = 0;
  h.pending = [];
  const element = component();
  for (const run of h.pending) run();
  return element;
}

function setWindowBottom(bottom: number) {
  h.ref.current.measureInWindow.mockImplementation((cb) => cb(0, 54, 360, bottom - 54));
}

function emit(name: string, screenY: number, height: number) {
  const listener = h.listeners.get(name);
  expect(listener, name).toBeDefined();
  listener?.({ endCoordinates: { screenX: 0, screenY, width: 360, height } });
}

const layout: LayoutChangeEvent = {
  nativeEvent: { layout: { x: 0, y: 0, width: 360, height: 444 } },
} as LayoutChangeEvent;

describe("KeyboardAvoidingContainer", () => {
  it("只补窗口底边和键盘顶部之间的实际遮挡量", () => {
    expect(computeAndroidKeyboardPadding(752, 498)).toBe(254);
    expect(computeAndroidKeyboardPadding(498, 498)).toBe(0);
    expect(computeAndroidKeyboardPadding(480, 498)).toBe(0);
  });

  it("保留 iOS 原生避让方式和调用方偏移", () => {
    h.os = "ios";
    const onLayout = vi.fn();
    const element = KeyboardAvoidingContainer({
      behavior: "padding",
      enabled: true,
      keyboardVerticalOffset: 40,
      onLayout,
      style: { flex: 1 },
      children: "child",
    });
    expect(element.type).toBe(KeyboardAvoidingView);
    expect(element.props).toMatchObject({
      behavior: "padding",
      enabled: true,
      keyboardVerticalOffset: 40,
      onLayout,
      style: { flex: 1 },
      children: "child",
    });
  });

  it("Android 页面以安全区修正测量原点；resize 后不重复垫高，隐藏后恢复原样式", () => {
    const style = { flex: 1, paddingBottom: 16 };
    const onLayout = vi.fn();
    const container = KeyboardAvoidingContainer({
      style,
      onLayout,
      keyboardVerticalOffset: 60,
      androidWindowTopInset: 40,
    });
    const view = () => render(() => container.type(container.props));
    expect(view().type).toBe(View);
    expect(view().props.style).toBe(style);

    emit("keyboardDidShow", 498, 294);
    view();
    expect(view().props.style).toEqual([style, { paddingBottom: 294 }]);

    setWindowBottom(458);
    view().props.onLayout(layout);
    expect(onLayout).toHaveBeenCalledWith(layout);
    expect(view().props.style).toBe(style);

    setWindowBottom(752);
    view().props.onLayout(layout);
    emit("keyboardDidHide", 750, 0);
    expect(view().props.style).toBe(style);
  });

  it("挂载时接上已弹出的键盘，禁用时保留调用方样式", () => {
    h.metrics = { screenX: 0, screenY: 498, width: 360, height: 294 };
    const style = { flex: 1, padding: 24 };
    const container = KeyboardAvoidingContainer({ style, enabled: true });
    const view = (enabled: boolean) => render(() => container.type({ ...container.props, enabled }));
    view(true);
    expect(view(true).props.style).toEqual([style, { paddingBottom: 254 }]);
    expect(view(false).props.style).toBe(style);
  });
});

describe("useKeyboardVisibility", () => {
  it("Android 只把有高度的键盘当作可见，收起事件即使有坐标也清零", () => {
    expect(render(useKeyboardVisibility)).toBe(false);
    emit("keyboardDidShow", 498, 0);
    expect(render(useKeyboardVisibility)).toBe(false);
    emit("keyboardDidShow", 498, 294);
    expect(render(useKeyboardVisibility)).toBe(true);
    emit("keyboardDidHide", 752, 0);
    expect(render(useKeyboardVisibility)).toBe(false);
  });

  it("iOS 从键盘动画开始即更新可见态", () => {
    h.os = "ios";
    expect(render(useKeyboardVisibility)).toBe(false);
    emit("keyboardWillShow", 498, 294);
    expect(render(useKeyboardVisibility)).toBe(true);
    emit("keyboardWillHide", 752, 0);
    expect(render(useKeyboardVisibility)).toBe(false);
    emit("keyboardWillShow", 498, 294);
    emit("keyboardDidHide", 752, 0);
    expect(render(useKeyboardVisibility)).toBe(false);
  });
});
