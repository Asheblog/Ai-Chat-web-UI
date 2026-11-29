import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  View,
  type KeyboardAvoidingViewProps,
  type KeyboardMetrics,
  type ViewProps,
} from "react-native";

/** The view bottom and keyboard top are measured in the same window coordinates. */
export function computeAndroidKeyboardPadding(
  windowBottom: number,
  keyboardTop: number,
): number {
  return Math.max(0, Math.round(windowBottom - keyboardTop));
}

function useKeyboardMetrics(): KeyboardMetrics | null {
  const ios = Platform.OS === "ios";
  const [keyboard, setKeyboard] = useState<KeyboardMetrics | null>(() => Keyboard.metrics() ?? null);

  useEffect(() => {
    const hide = () => setKeyboard(null);
    const subscriptions = [
      Keyboard.addListener(ios ? "keyboardWillShow" : "keyboardDidShow", (event) => {
        const coords = event.endCoordinates;
        setKeyboard(coords.height > 0 ? coords : null);
      }),
      Keyboard.addListener("keyboardDidHide", hide),
    ];
    if (ios) subscriptions.push(Keyboard.addListener("keyboardWillHide", hide));

    return () => subscriptions.forEach((subscription) => subscription.remove());
  }, [ios]);

  return keyboard && keyboard.height > 0 ? keyboard : null;
}

export function useKeyboardVisibility(): boolean {
  return useKeyboardMetrics() !== null;
}

type KeyboardAvoidingContainerProps = ViewProps &
  Pick<KeyboardAvoidingViewProps, "behavior" | "enabled" | "keyboardVerticalOffset"> & {
    /** Top inset omitted by Fabric when measuring the app window; full-screen modals use 0. */
    androidWindowTopInset?: number;
  };

export function KeyboardAvoidingContainer({
  behavior = "padding",
  enabled = true,
  keyboardVerticalOffset = 0,
  androidWindowTopInset = 0,
  ...props
}: KeyboardAvoidingContainerProps) {
  if (Platform.OS === "ios") {
    return (
      <KeyboardAvoidingView
        behavior={behavior}
        enabled={enabled}
        keyboardVerticalOffset={keyboardVerticalOffset}
        {...props}
      />
    );
  }

  return <AndroidKeyboardAvoidingView enabled={enabled} windowTopInset={androidWindowTopInset} {...props} />;
}

function AndroidKeyboardAvoidingView({
  enabled,
  onLayout,
  style,
  windowTopInset,
  ...props
}: ViewProps & { enabled: boolean; windowTopInset: number }) {
  const keyboard = useKeyboardMetrics();
  const keyboardTop = enabled ? keyboard?.screenY : undefined;
  const view = useRef<View>(null);
  const [windowBottom, setWindowBottom] = useState<number>();
  const measure = useCallback(() => {
    if (keyboardTop !== undefined) {
      view.current?.measureInWindow((_x, y, _width, height) => setWindowBottom(y + height));
    } else {
      setWindowBottom(undefined);
    }
  }, [keyboardTop]);

  useLayoutEffect(measure, [measure]);

  // Android RN 0.85 routes keyboardDidHide through its show/change handler.
  // Drop only the keyboard inset on hide; keep the caller’s original padding.
  const paddingBottom =
    windowBottom !== undefined && keyboardTop !== undefined
      ? computeAndroidKeyboardPadding(windowBottom + windowTopInset, keyboardTop)
      : 0;

  return (
    <View
      {...props}
      collapsable={false}
      ref={view}
      onLayout={(event) => {
        measure();
        onLayout?.(event);
      }}
      style={paddingBottom > 0 ? [style, { paddingBottom }] : style}
    />
  );
}
