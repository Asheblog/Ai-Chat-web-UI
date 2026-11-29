import { useCallback, useEffect, useState, type ReactNode } from "react";
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  View,
  type StyleProp,
  type ViewProps,
  type ViewStyle,
} from "react-native";

/** Android 键盘避让容器自身的布局坐标（相对屏幕窗口顶部） */
export type AndroidKeyboardFrame = {
  y: number;
  height: number;
};

/** Android 软键盘当前在屏幕坐标系下的位置与高度 */
export type AndroidKeyboardMetrics = {
  screenY: number;
  height: number;
};

/**
 * 计算 Android 端需要补充的底部内边距。
 *
 * React Native 0.85 的 KeyboardAvoidingView 在 Android 上把 keyboardDidHide 误绑到
 * _onKeyboardChange，导致首次收起键盘后仍残留 +keyboardVerticalOffset 的底部空白；
 * 这里在键盘隐藏或无高度时严格归零，并在 adjustResize 已压缩容器高度时避免双重垫高。
 */
export function computeAndroidKeyboardPadding({
  enabled,
  frame,
  keyboard,
  keyboardVerticalOffset,
}: {
  enabled: boolean;
  frame: AndroidKeyboardFrame | null;
  keyboard: AndroidKeyboardMetrics | null;
  keyboardVerticalOffset: number;
}): number {
  if (!enabled || !frame || !keyboard || keyboard.height <= 0) {
    return 0;
  }
  return Math.max(
    0,
    Math.round(frame.y + frame.height - (keyboard.screenY - keyboardVerticalOffset)),
  );
}

/**
 * 监听当前软键盘可见状态，兼容未实现完整 Keyboard API 的精简测试环境。
 */
export function useKeyboardVisibility(): boolean {
  const isIos = Platform.OS === "ios";
  const [visible, setVisible] = useState<boolean>(() =>
    typeof Keyboard?.isVisible === "function" ? Keyboard.isVisible() : false,
  );

  useEffect(() => {
    if (typeof Keyboard?.addListener !== "function") {
      return;
    }

    if (isIos) {
      const subs = [
        Keyboard.addListener("keyboardWillShow", () => setVisible(true)),
        Keyboard.addListener("keyboardWillHide", () => setVisible(false)),
        Keyboard.addListener("keyboardDidHide", () => setVisible(false)),
      ];
      return () => {
        for (const sub of subs) {
          sub.remove();
        }
      };
    }

    const subs = [
      Keyboard.addListener("keyboardDidShow", (event) => {
        setVisible((event?.endCoordinates?.height ?? 1) > 0);
      }),
      Keyboard.addListener("keyboardDidHide", () => setVisible(false)),
    ];
    return () => {
      for (const sub of subs) {
        sub.remove();
      }
    };
  }, [isIos]);

  return visible;
}

export type KeyboardAvoidingContainerProps = Omit<
  ViewProps,
  "style" | "children" | "onLayout"
> & {
  /** iOS 透传给原生 KeyboardAvoidingView 的避让模式 */
  behavior?: "padding" | "height" | "position";
  /** 是否启用键盘避让 */
  enabled?: boolean;
  /** 容器顶部与屏幕顶部的额外偏移量 */
  keyboardVerticalOffset?: number;
  style?: StyleProp<ViewStyle>;
  children?: ReactNode;
  onLayout?: ViewProps["onLayout"];
};

/**
 * 跨平台键盘避让容器：iOS 沿用原生 KeyboardAvoidingView，
 * Android 直接基于容器布局与键盘事件计算 paddingBottom，避免收起后残留偏移空白。
 */
export function KeyboardAvoidingContainer({
  behavior = "padding",
  enabled = true,
  keyboardVerticalOffset = 0,
  style,
  children,
  onLayout,
  ...rest
}: KeyboardAvoidingContainerProps) {
  const isIos = Platform.OS === "ios";
  const [frame, setFrame] = useState<AndroidKeyboardFrame | null>(null);
  const [keyboard, setKeyboard] = useState<AndroidKeyboardMetrics | null>(null);

  useEffect(() => {
    if (isIos) {
      return;
    }

    if (
      typeof Keyboard?.isVisible === "function" &&
      Keyboard.isVisible() &&
      typeof Keyboard?.metrics === "function"
    ) {
      const metrics = Keyboard.metrics();
      if (metrics && metrics.height > 0) {
        setKeyboard({ screenY: metrics.screenY, height: metrics.height });
      }
    }

    if (typeof Keyboard?.addListener !== "function") {
      return;
    }

    const showSub = Keyboard.addListener("keyboardDidShow", (event) => {
      const coords = event?.endCoordinates;
      if (coords && coords.height > 0) {
        setKeyboard({ screenY: coords.screenY, height: coords.height });
      } else {
        setKeyboard(null);
      }
    });

    const hideSub = Keyboard.addListener("keyboardDidHide", () => {
      setKeyboard(null);
    });

    return () => {
      showSub.remove();
      hideSub.remove();
    };
  }, [isIos]);

  const handleLayout = useCallback<NonNullable<ViewProps["onLayout"]>>(
    (event) => {
      const { y, height } = event.nativeEvent.layout;
      setFrame((prev) => (prev && prev.y === y && prev.height === height ? prev : { y, height }));
      onLayout?.(event);
    },
    [onLayout],
  );

  if (isIos) {
    return (
      <KeyboardAvoidingView
        behavior={behavior}
        enabled={enabled}
        keyboardVerticalOffset={keyboardVerticalOffset}
        onLayout={onLayout}
        style={style}
        {...rest}
      >
        {children}
      </KeyboardAvoidingView>
    );
  }

  const paddingBottom = computeAndroidKeyboardPadding({
    enabled,
    frame,
    keyboard,
    keyboardVerticalOffset,
  });

  return (
    <View onLayout={handleLayout} style={[style, { paddingBottom }]} {...rest}>
      {children}
    </View>
  );
}
