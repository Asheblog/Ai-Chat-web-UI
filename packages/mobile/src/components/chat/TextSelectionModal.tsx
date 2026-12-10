import * as Clipboard from "expo-clipboard";
import { useEffect, useRef, useState } from "react";
import {
  Keyboard,
  Modal,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { ChatMessage } from "../../chat-types";
import { successTap } from "../../native/haptics";
import type { AppTheme } from "../../theme/tokens";
import { radii, spacing } from "../../theme/tokens";
import { contentToText } from "../../screens/chat-message-utils";
import { Button, IconButton } from "../ui/UiPrimitives";

export type TextSelectionRange = { start: number; end: number };

const HEX_COLOR_PATTERN = /^#([0-9a-fA-F]{6})$/;

/**
 * 可选中文本的选区高亮色：
 * - iOS 原生选区由 TextInput 自己绘制，直接用品牌主色；
 * - Android 的 `Text selectionColor` 只能拿到半透明色块，品牌色转 rgba 才不会盖住文字；
 *   深浅色模式给不同透明度，暗色下需要更明显的底纹。
 */
export function resolveSelectionColor(theme: AppTheme, platformOs: string = Platform.OS): string {
  if (platformOs === "ios") {
    return theme.primary;
  }

  const match = HEX_COLOR_PATTERN.exec(typeof theme.primary === "string" ? theme.primary.trim() : "");
  if (!match) {
    return theme.primarySurface;
  }

  const hex = match[1];
  const red = Number.parseInt(hex.slice(0, 2), 16);
  const green = Number.parseInt(hex.slice(2, 4), 16);
  const blue = Number.parseInt(hex.slice(4, 6), 16);
  const alpha = theme.scheme === "dark" ? 0.38 : 0.25;
  return `rgba(${red}, ${green}, ${blue}, ${alpha})`;
}

function clampSelectionIndex(value: number | null | undefined, textLength: number): number {
  const max =
    typeof textLength === "number" && Number.isFinite(textLength)
      ? Math.max(0, Math.floor(textLength))
      : 0;
  // NaN 没有可用的位置信息，落回 0；±Infinity 交给 Math.min/max 夹到边界。
  if (typeof value !== "number" || Number.isNaN(value)) {
    return 0;
  }
  return Math.min(max, Math.max(0, Math.floor(value)));
}

/** 把原生选区夹到正文范围内，并保证 start <= end（部分输入法会回传反向选区）。 */
export function normalizeSelectionRange(
  selection: TextSelectionRange | null | undefined,
  textLength: number,
): TextSelectionRange {
  const start = clampSelectionIndex(selection?.start, textLength);
  const end = clampSelectionIndex(selection?.end, textLength);
  return start <= end ? { start, end } : { start: end, end: start };
}

export function extractSelectedText(
  text: string,
  selection: TextSelectionRange | null | undefined,
): string {
  const range = normalizeSelectionRange(selection, text.length);
  return text.slice(range.start, range.end);
}

/**
 * 消息可选中正文：优先纯文本 content；只有富消息（富文本 + 图片）把正文放在 parts 里时，
 * 才拼接 text part，保证「复制全文 / 选择部分文字」对 richPayload-only 消息同样可用。
 */
export function extractSelectableMessageText(
  message: Pick<ChatMessage, "content" | "richPayload">,
): string {
  const contentText = contentToText(message.content);
  if (contentText.trim().length > 0) {
    return contentText;
  }

  const texts: string[] = [];
  for (const part of message.richPayload?.parts ?? []) {
    if (part.type !== "text") continue;
    // 只丢弃纯空白 parts；正文本身必须原样保留，否则复制代码块会丢掉缩进与换行。
    if (part.text.trim().length > 0) {
      texts.push(part.text);
    }
  }
  return texts.join("\n\n");
}

export function TextSelectionModal({
  visible,
  text,
  title = "选择文字",
  theme,
  onClose,
}: {
  visible: boolean;
  text: string;
  title?: string;
  theme: AppTheme;
  onClose: () => void;
}) {
  const insets = useSafeAreaInsets();
  const [selection, setSelection] = useState<TextSelectionRange>({ start: 0, end: 0 });
  const [copiedKind, setCopiedKind] = useState<"selection" | "all" | null>(null);
  const feedbackTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isIos = Platform.OS === "ios";

  const clearFeedbackTimer = () => {
    if (feedbackTimerRef.current) {
      clearTimeout(feedbackTimerRef.current);
      feedbackTimerRef.current = null;
    }
  };

  // 每次打开或切换正文都从零开始：残留的旧选区会复制到上一条消息的文字。
  useEffect(() => {
    setSelection({ start: 0, end: 0 });
    setCopiedKind(null);
    clearFeedbackTimer();
  }, [text, visible]);

  useEffect(() => {
    return () => {
      if (feedbackTimerRef.current) {
        clearTimeout(feedbackTimerRef.current);
      }
    };
  }, []);

  const selectedText = extractSelectedText(text, selection);
  const hasSelection = selectedText.length > 0;
  // Android 的 selectable Text 由系统 ActionMode 负责复制，应用内拿不到选区，
  // 因此不能渲染「复制选中内容」，也不能用「已选择」文案暗示应用接管了选区。
  const canCopySelection = isIos && hasSelection;

  const flashCopied = (kind: "selection" | "all") => {
    setCopiedKind(kind);
    clearFeedbackTimer();
    feedbackTimerRef.current = setTimeout(() => setCopiedKind(null), 1600);
  };

  const handleCopySelected = async () => {
    if (!selectedText) return;
    await Clipboard.setStringAsync(selectedText);
    await successTap();
    flashCopied("selection");
  };

  const handleCopyAll = async () => {
    if (!text) return;
    await Clipboard.setStringAsync(text);
    await successTap();
    flashCopied("all");
  };

  const subtitle = !isIos
    ? "长按文字选择，使用系统「复制」；也可复制全文"
    : hasSelection
      ? `已选择 ${selectedText.length} 个字符`
      : "长按或拖动文字以选择需要复制的内容";

  return (
    <Modal
      animationType="slide"
      navigationBarTranslucent
      onRequestClose={onClose}
      onShow={() => Keyboard.dismiss()}
      presentationStyle="overFullScreen"
      statusBarTranslucent
      transparent
      visible={visible}
    >
      <View style={[styles.overlay, { backgroundColor: theme.scrim }]}>
        <Pressable
          accessible={false}
          importantForAccessibility="no"
          onPress={onClose}
          style={styles.backdrop}
        />
        <View
          style={[
            styles.sheet,
            { backgroundColor: theme.surface, borderTopColor: theme.border },
          ]}
        >
          <View style={[styles.handle, { backgroundColor: theme.borderStrong }]} />

          <View style={[styles.header, { borderBottomColor: theme.border }]}>
            <View style={styles.headerText}>
              <Text style={[styles.title, { color: theme.foreground }]}>{title}</Text>
              <Text style={[styles.subtitle, { color: theme.tertiaryForeground }]}>
                {subtitle}
              </Text>
            </View>
            <IconButton icon="close" label="关闭面板" onPress={onClose} size={18} theme={theme} />
          </View>

          <View style={styles.body}>
            {isIos ? (
              // iOS 只有可编辑性关闭的 TextInput 才能拿到稳定选区；外层不能再套 ScrollView，
              // 否则长按拖动的选中手势会被滚动容器抢走。
              <TextInput
                accessibilityLabel="可选择的消息正文"
                autoCorrect={false}
                contextMenuHidden={false}
                editable={false}
                multiline
                onSelectionChange={(event) =>
                  setSelection(normalizeSelectionRange(event.nativeEvent.selection, text.length))
                }
                scrollEnabled
                selectTextOnFocus={false}
                selectionColor={resolveSelectionColor(theme, "ios")}
                showSoftInputOnFocus={false}
                spellCheck={false}
                style={[styles.iosInput, { color: theme.foreground }]}
                textAlignVertical="top"
                value={text}
              />
            ) : (
              // Android 的 editable={false} TextInput 无法拖动选择，改由可选中 Text 承担。
              <ScrollView
                contentContainerStyle={styles.androidScrollContent}
                keyboardShouldPersistTaps="handled"
                showsVerticalScrollIndicator
              >
                <Text
                  selectable
                  selectionColor={resolveSelectionColor(theme, Platform.OS)}
                  style={[styles.selectableText, { color: theme.foreground }]}
                >
                  {text}
                </Text>
              </ScrollView>
            )}
          </View>

          <View
            style={[
              styles.footer,
              {
                borderTopColor: theme.border,
                paddingBottom: Math.max(spacing.lg, insets.bottom + spacing.sm),
              },
            ]}
          >
            {canCopySelection ? (
              <Button
                icon="content-copy"
                label={copiedKind === "selection" ? "已复制选中" : "复制选中内容"}
                onPress={() => void handleCopySelected()}
                style={styles.footerButton}
                theme={theme}
                variant="primary"
              />
            ) : null}
            <Button
              icon="content-copy"
              label={copiedKind === "all" ? "已复制全文" : "复制全文"}
              onPress={() => void handleCopyAll()}
              style={styles.footerButton}
              theme={theme}
              variant={canCopySelection ? "secondary" : "primary"}
            />
          </View>
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  overlay: {
    flex: 1,
    justifyContent: "flex-end",
  },
  backdrop: {
    flex: 1,
  },
  sheet: {
    borderTopLeftRadius: 22,
    borderTopRightRadius: 22,
    borderTopWidth: StyleSheet.hairlineWidth,
    maxHeight: "84%",
    paddingTop: 10,
  },
  handle: {
    alignSelf: "center",
    borderRadius: radii.pill,
    height: 4,
    width: 40,
  },
  header: {
    alignItems: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    columnGap: spacing.sm,
    flexDirection: "row",
    justifyContent: "space-between",
    marginTop: 6,
    paddingBottom: spacing.md,
    paddingHorizontal: spacing.lg,
  },
  headerText: {
    flex: 1,
    rowGap: 2,
  },
  title: {
    fontSize: 17,
    fontWeight: "700",
  },
  subtitle: {
    fontSize: 12,
    lineHeight: 17,
  },
  body: {
    flexShrink: 1,
    paddingHorizontal: spacing.lg,
    paddingVertical: spacing.md,
  },
  iosInput: {
    borderRadius: radii.md,
    fontSize: 15,
    lineHeight: 22,
    maxHeight: 360,
    minHeight: 180,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  androidScrollContent: {
    paddingHorizontal: spacing.xs,
    paddingVertical: spacing.xs,
  },
  selectableText: {
    fontSize: 15,
    lineHeight: 22,
  },
  footer: {
    borderTopWidth: StyleSheet.hairlineWidth,
    columnGap: spacing.sm,
    flexDirection: "row",
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    rowGap: spacing.sm,
  },
  footerButton: {
    flex: 1,
  },
});
