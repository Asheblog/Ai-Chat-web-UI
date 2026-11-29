import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ReactElement } from "react";

type KeyboardListener = (event?: { endCoordinates?: { screenY: number; height: number } }) => void;

const mockState = vi.hoisted(() => ({
  os: "android" as "android" | "ios",
  isVisible: false,
  metrics: undefined as { screenX: number; screenY: number; width: number; height: number } | undefined,
  hasAddListener: true,
  hasIsVisible: true,
  hasMetrics: true,
  listeners: new Map<string, Set<KeyboardListener>>(),
  hookStates: [] as unknown[],
  hookCursor: 0,
  effectRan: false,
  cleanups: [] as Array<() => void>,
  pendingEffects: [] as Array<() => void | (() => void)>,
}));

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return {
    ...actual,
    useState: <T>(initial: T | (() => T)) => {
      const idx = mockState.hookCursor++;
      if (!(idx in mockState.hookStates)) {
        mockState.hookStates[idx] =
          typeof initial === "function" ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = mockState.hookStates[idx] as T;
        mockState.hookStates[idx] =
          typeof next === "function" ? (next as (p: T) => T)(prev) : next;
      };
      return [mockState.hookStates[idx] as T, setState] as const;
    },
    useEffect: (effect: () => void | (() => void)) => {
      if (!mockState.effectRan) {
        mockState.pendingEffects.push(effect);
      }
    },
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
  };
});

vi.mock("react-native", () => {
  const Keyboard = {
    dismiss: vi.fn(),
    get isVisible() {
      return mockState.hasIsVisible ? () => mockState.isVisible : undefined;
    },
    get metrics() {
      return mockState.hasMetrics ? () => mockState.metrics : undefined;
    },
    get addListener() {
      if (!mockState.hasAddListener) return undefined;
      return (eventName: string, cb: KeyboardListener) => {
        const set = mockState.listeners.get(eventName) ?? new Set<KeyboardListener>();
        set.add(cb);
        mockState.listeners.set(eventName, set);
        return {
          remove: () => {
            set.delete(cb);
          },
        };
      };
    },
  };

  return {
    Keyboard,
    KeyboardAvoidingView: () => null,
    Platform: {
      get OS() {
        return mockState.os;
      },
    },
    View: () => null,
  };
});

import { KeyboardAvoidingView, View } from "react-native";
import {
  KeyboardAvoidingContainer,
  computeAndroidKeyboardPadding,
  useKeyboardVisibility,
} from "./KeyboardAvoidingContainer";

function resetHarness(os: "android" | "ios" = "android") {
  for (const cleanup of mockState.cleanups) {
    cleanup();
  }
  mockState.os = os;
  mockState.isVisible = false;
  mockState.metrics = undefined;
  mockState.hasAddListener = true;
  mockState.hasIsVisible = true;
  mockState.hasMetrics = true;
  mockState.listeners.clear();
  mockState.hookStates = [];
  mockState.hookCursor = 0;
  mockState.effectRan = false;
  mockState.cleanups = [];
  mockState.pendingEffects = [];
}

function renderWithHooks<T>(renderFn: () => T): T {
  mockState.hookCursor = 0;
  mockState.pendingEffects = [];
  const result = renderFn();
  if (!mockState.effectRan) {
    mockState.effectRan = true;
    for (const effect of mockState.pendingEffects) {
      const cleanup = effect();
      if (typeof cleanup === "function") {
        mockState.cleanups.push(cleanup);
      }
    }
  }
  return result;
}

function emitKeyboardEvent(
  eventName: string,
  payload?: { endCoordinates?: { screenY: number; height: number } },
) {
  const set = mockState.listeners.get(eventName);
  if (!set) return;
  for (const cb of set) {
    cb(payload);
  }
}

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  return typeof style === "object" ? (style as Record<string, unknown>) : {};
}

describe("computeAndroidKeyboardPadding", () => {
  it("键盘收起后（keyboard: null）即使带 keyboardVerticalOffset: 40 也严格返回 0", () => {
    expect(
      computeAndroidKeyboardPadding({
        enabled: true,
        frame: { y: 54, height: 698 },
        keyboard: null,
        keyboardVerticalOffset: 40,
      }),
    ).toBe(0);
  });

  it("在 keyboard.height === 0、enabled: false 或 frame: null 时返回 0", () => {
    expect(
      computeAndroidKeyboardPadding({
        enabled: true,
        frame: { y: 54, height: 698 },
        keyboard: { screenY: 498, height: 0 },
        keyboardVerticalOffset: 40,
      }),
    ).toBe(0);

    expect(
      computeAndroidKeyboardPadding({
        enabled: false,
        frame: { y: 54, height: 698 },
        keyboard: { screenY: 498, height: 294 },
        keyboardVerticalOffset: 40,
      }),
    ).toBe(0);

    expect(
      computeAndroidKeyboardPadding({
        enabled: true,
        frame: null,
        keyboard: { screenY: 498, height: 294 },
        keyboardVerticalOffset: 40,
      }),
    ).toBe(0);
  });

  it("Android 15/16 edge-to-edge 下返回精确抬升高度", () => {
    expect(
      computeAndroidKeyboardPadding({
        enabled: true,
        frame: { y: 54, height: 698 },
        keyboard: { screenY: 498, height: 294 },
        keyboardVerticalOffset: 40,
      }),
    ).toBe(294);
  });

  it("Android 10-14 adjustResize 压缩容器高度后返回 0，避免双重垫高", () => {
    expect(
      computeAndroidKeyboardPadding({
        enabled: true,
        frame: { y: 54, height: 404 },
        keyboard: { screenY: 498, height: 294 },
        keyboardVerticalOffset: 40,
      }),
    ).toBe(0);
  });

  it("键盘高度变化时同步更新，并在收起后重置为 0", () => {
    const shown = computeAndroidKeyboardPadding({
      enabled: true,
      frame: { y: 54, height: 698 },
      keyboard: { screenY: 498, height: 294 },
      keyboardVerticalOffset: 40,
    });
    expect(shown).toBe(294);

    const taller = computeAndroidKeyboardPadding({
      enabled: true,
      frame: { y: 54, height: 698 },
      keyboard: { screenY: 440, height: 352 },
      keyboardVerticalOffset: 40,
    });
    expect(taller).toBe(352);

    const hidden = computeAndroidKeyboardPadding({
      enabled: true,
      frame: { y: 54, height: 698 },
      keyboard: null,
      keyboardVerticalOffset: 40,
    });
    expect(hidden).toBe(0);
  });
});

describe("KeyboardAvoidingContainer 跨平台行为", () => {
  beforeEach(() => {
    resetHarness("android");
  });

  it("iOS 端透传给原生 KeyboardAvoidingView", () => {
    resetHarness("ios");
    const onLayout = vi.fn();
    const element = renderWithHooks(() =>
      KeyboardAvoidingContainer({
        behavior: "padding",
        enabled: true,
        keyboardVerticalOffset: 40,
        onLayout,
        style: { flex: 1 },
        children: "child",
      }),
    ) as ReactElement<Record<string, unknown>>;

    expect(element.type).toBe(KeyboardAvoidingView);
    expect(element.props.behavior).toBe("padding");
    expect(element.props.enabled).toBe(true);
    expect(element.props.keyboardVerticalOffset).toBe(40);
    expect(element.props.onLayout).toBe(onLayout);
    expect(element.props.style).toEqual({ flex: 1 });
    expect(element.props.children).toBe("child");
  });

  it("Android 端隐藏键盘时渲染 paddingBottom: 0 的 View，弹出与收起后正确切换", () => {
    const userOnLayout = vi.fn();
    const props = {
      keyboardVerticalOffset: 40,
      onLayout: userOnLayout,
      style: { flex: 1 },
      children: "content",
    };

    const initial = renderWithHooks(() =>
      KeyboardAvoidingContainer(props),
    ) as ReactElement<Record<string, unknown>>;
    expect(initial.type).toBe(View);
    expect(flattenStyle(initial.props.style)).toMatchObject({ flex: 1, paddingBottom: 0 });

    const layoutHandler = initial.props.onLayout as (e: {
      nativeEvent: { layout: { x: number; y: number; width: number; height: number } };
    }) => void;
    layoutHandler({ nativeEvent: { layout: { x: 0, y: 54, width: 390, height: 698 } } });
    expect(userOnLayout).toHaveBeenCalledTimes(1);

    emitKeyboardEvent("keyboardDidShow", {
      endCoordinates: { screenY: 498, height: 294 },
    });
    const shown = renderWithHooks(() =>
      KeyboardAvoidingContainer(props),
    ) as ReactElement<Record<string, unknown>>;
    expect(flattenStyle(shown.props.style)).toMatchObject({ flex: 1, paddingBottom: 294 });

    emitKeyboardEvent("keyboardDidHide");
    const hidden = renderWithHooks(() =>
      KeyboardAvoidingContainer(props),
    ) as ReactElement<Record<string, unknown>>;
    expect(flattenStyle(hidden.props.style)).toMatchObject({ flex: 1, paddingBottom: 0 });
  });

  it("Android 端在初始键盘已可见时通过 Keyboard.metrics 种入状态", () => {
    mockState.isVisible = true;
    mockState.metrics = { screenX: 0, screenY: 498, width: 390, height: 294 };

    const first = renderWithHooks(() =>
      KeyboardAvoidingContainer({ keyboardVerticalOffset: 40, children: null }),
    ) as ReactElement<Record<string, unknown>>;
    const layoutHandler = first.props.onLayout as (e: {
      nativeEvent: { layout: { x: number; y: number; width: number; height: number } };
    }) => void;
    layoutHandler({ nativeEvent: { layout: { x: 0, y: 54, width: 390, height: 698 } } });

    const seeded = renderWithHooks(() =>
      KeyboardAvoidingContainer({ keyboardVerticalOffset: 40, children: null }),
    ) as ReactElement<Record<string, unknown>>;
    expect(flattenStyle(seeded.props.style)).toMatchObject({ paddingBottom: 294 });
  });
});

describe("useKeyboardVisibility", () => {
  beforeEach(() => {
    resetHarness("android");
  });

  it("缺少 Keyboard.isVisible / Keyboard.addListener 的精简 mock 环境不抛错", () => {
    mockState.hasIsVisible = false;
    mockState.hasAddListener = false;

    const visible = renderWithHooks(() => useKeyboardVisibility());
    expect(visible).toBe(false);
  });

  it("Android 监听 keyboardDidShow 与 keyboardDidHide 更新可见态", () => {
    expect(renderWithHooks(() => useKeyboardVisibility())).toBe(false);

    emitKeyboardEvent("keyboardDidShow", { endCoordinates: { screenY: 500, height: 280 } });
    expect(renderWithHooks(() => useKeyboardVisibility())).toBe(true);

    emitKeyboardEvent("keyboardDidHide");
    expect(renderWithHooks(() => useKeyboardVisibility())).toBe(false);
  });

  it("iOS 监听 keyboardWillShow / keyboardWillHide / keyboardDidHide 更新可见态", () => {
    resetHarness("ios");
    expect(renderWithHooks(() => useKeyboardVisibility())).toBe(false);

    emitKeyboardEvent("keyboardWillShow");
    expect(renderWithHooks(() => useKeyboardVisibility())).toBe(true);

    emitKeyboardEvent("keyboardWillHide");
    expect(renderWithHooks(() => useKeyboardVisibility())).toBe(false);

    emitKeyboardEvent("keyboardWillShow");
    expect(renderWithHooks(() => useKeyboardVisibility())).toBe(true);

    emitKeyboardEvent("keyboardDidHide");
    expect(renderWithHooks(() => useKeyboardVisibility())).toBe(false);
  });
});
