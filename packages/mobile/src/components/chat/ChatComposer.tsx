import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useState, type ReactNode } from "react";
import {
  ActivityIndicator,
  Image,
  Keyboard,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";

import type { ChatMessage } from "../../chat-types";
import { lightTap } from "../../native/haptics";
import type { AppTheme } from "../../theme/tokens";
import { radii, spacing } from "../../theme/tokens";
import type { PendingImageAttachment, SessionDocumentItem } from "../../types/mobile";
import { ActionMenuModal } from "../ui/UiPrimitives";

type ChatComposerProps = {
  theme: AppTheme;
  value: string;
  onChangeText: (text: string) => void;
  onSend: () => void;
  onStop: () => void;
  isStreaming: boolean;
  canSend: boolean;
  reasoningEnabled: boolean;
  onToggleReasoning: () => void;
  webSearchEnabled: boolean;
  onToggleWebSearch: () => void;
  canUseWebSearch?: boolean;
  pythonToolEnabled?: boolean;
  onTogglePythonTool?: () => void;
  canUsePythonTool?: boolean;
  deepResearchEnabled?: boolean;
  onToggleDeepResearch?: () => void;
  isVisionEnabled?: boolean;
  selectedKbCount: number;
  selectedSkillsCount: number;
  onOpenExtensions: () => void;
  pendingImages: PendingImageAttachment[];
  onRemoveImage: (id: string) => void;
  onPickCamera: () => void;
  onPickGallery: () => void;
  onPickDocument: () => void;
  isUploadingDoc: boolean;
  sessionDocuments: SessionDocumentItem[];
  onDetachDocument: (docId: number) => void;
  replyToMessage: ChatMessage | null;
  onClearReply: () => void;
  isListeningVoice: boolean;
  onPressVoice: () => void;
  bottomInset?: number;
};

export function ChatComposer({
  theme,
  value,
  onChangeText,
  onSend,
  onStop,
  isStreaming,
  canSend,
  reasoningEnabled,
  onToggleReasoning,
  webSearchEnabled,
  onToggleWebSearch,
  canUseWebSearch = true,
  pythonToolEnabled = false,
  onTogglePythonTool,
  canUsePythonTool = false,
  deepResearchEnabled = false,
  onToggleDeepResearch,
  isVisionEnabled = true,
  selectedKbCount,
  selectedSkillsCount,
  onOpenExtensions,
  pendingImages,
  onRemoveImage,
  onPickCamera,
  onPickGallery,
  onPickDocument,
  isUploadingDoc,
  sessionDocuments,
  onDetachDocument,
  replyToMessage,
  onClearReply,
  isListeningVoice,
  onPressVoice,
  bottomInset = 0,
}: ChatComposerProps) {
  const [attachMenuOpen, setAttachMenuOpen] = useState(false);
  const extCount = selectedKbCount + selectedSkillsCount;

  return (
    <View
      style={[
        styles.wrapper,
        {
          backgroundColor: theme.surface,
          borderTopColor: theme.border,
          paddingBottom: Math.max(spacing.md, bottomInset + 6),
        },
      ]}
    >
      {replyToMessage ? (
        <View
          style={[
            styles.replyBanner,
            { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
          ]}
        >
          <MaterialCommunityIcons color={theme.signalText} name="reply" size={16} />
          <Text numberOfLines={1} style={[styles.replyText, { color: theme.mutedForeground }]}>
            引用：{replyToMessage.content.trim() || "历史消息"}
          </Text>
          <Pressable
            accessibilityLabel="取消引用"
            accessibilityRole="button"
            onPress={onClearReply}
            style={styles.replyCloseBtn}
          >
            <MaterialCommunityIcons color={theme.tertiaryForeground} name="close" size={16} />
          </Pressable>
        </View>
      ) : null}

      {pendingImages.length > 0 || sessionDocuments.length > 0 || isUploadingDoc ? (
        <ScrollView
          contentContainerStyle={styles.attachmentStrip}
          horizontal
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
        >
          {pendingImages.map((img) => (
            <View key={img.id} style={styles.thumbWrap}>
              <Image source={{ uri: img.uri }} style={styles.thumbImg} />
              <Pressable
                accessibilityLabel="移除图片附件"
                accessibilityRole="button"
                hitSlop={13}
                onPress={() => onRemoveImage(img.id)}
                style={[styles.thumbRemove, { backgroundColor: theme.foreground }]}
              >
                <MaterialCommunityIcons color={theme.surface} name="close" size={12} />
              </Pressable>
            </View>
          ))}
          {sessionDocuments.map((doc) => (
            <View
              key={doc.id}
              style={[
                styles.docChip,
                { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
              ]}
            >
              <MaterialCommunityIcons color={theme.signalText} name="file-document-outline" size={14} />
              <Text numberOfLines={1} style={[styles.docChipText, { color: theme.foreground }]}>
                {doc.originalName || doc.filename}
              </Text>
              <Pressable
                accessibilityLabel={`移除文档附件 ${doc.originalName || doc.filename}`}
                accessibilityRole="button"
                hitSlop={15}
                onPress={() => onDetachDocument(doc.id)}
              >
                <MaterialCommunityIcons color={theme.tertiaryForeground} name="close" size={14} />
              </Pressable>
            </View>
          ))}
          {isUploadingDoc ? (
            <View
              style={[
                styles.docChip,
                { backgroundColor: theme.primarySurface, borderColor: theme.primary },
              ]}
            >
              <ActivityIndicator color={theme.primary} size="small" />
              <Text style={[styles.docChipText, { color: theme.signalText }]}>正在上传文档…</Text>
            </View>
          ) : null}
        </ScrollView>
      ) : null}

      <View style={styles.capabilityBar}>
        <ScrollView
          contentContainerStyle={styles.chipRow}
          horizontal
          keyboardShouldPersistTaps="handled"
          showsHorizontalScrollIndicator={false}
          style={styles.chipScroll}
        >
          <ComposerChip
            active={reasoningEnabled}
            icon="star-four-points"
            label="思考"
            onPress={() => {
              void lightTap();
              onToggleReasoning();
            }}
            theme={theme}
          />
          <ComposerChip
            active={canUseWebSearch && webSearchEnabled}
            icon="web"
            label="联网"
            muted={!canUseWebSearch}
            onPress={() => {
              void lightTap();
              onToggleWebSearch();
            }}
            theme={theme}
          />
          <ComposerChip
            active={canUsePythonTool && pythonToolEnabled}
            icon="language-python"
            label="Python"
            muted={!canUsePythonTool}
            onPress={() => {
              void lightTap();
              onTogglePythonTool?.();
            }}
            theme={theme}
          />
          <ComposerChip
            accessibilityLabel="深度研究"
            active={deepResearchEnabled}
            icon="compass-outline"
            label="研究"
            onPress={() => {
              void lightTap();
              onToggleDeepResearch?.();
            }}
            theme={theme}
          />
        </ScrollView>
        <View style={styles.toolsFixedWrap}>
          <ComposerChip
            active={extCount > 0}
            icon="tune-variant"
            label={extCount > 0 ? `工具(${extCount})` : "工具"}
            onPress={() => {
              void lightTap();
              onOpenExtensions();
            }}
            theme={theme}
          />
        </View>
      </View>

      <View
        style={[
          styles.inputBox,
          { backgroundColor: theme.background, borderColor: theme.borderStrong },
        ]}
      >
        <ComposerAction
          label="添加图片或文档"
          onPress={() => {
            Keyboard.dismiss();
            void lightTap();
            setAttachMenuOpen(true);
          }}
        >
          <View
            style={[
              styles.roundIconBtn,
              { backgroundColor: theme.surface, borderColor: theme.border },
            ]}
          >
            <MaterialCommunityIcons color={theme.mutedForeground} name="plus" size={20} />
          </View>
        </ComposerAction>

        <TextInput
          multiline
          onChangeText={onChangeText}
          placeholder="给 AIChat 发消息…"
          placeholderTextColor={theme.tertiaryForeground}
          style={[styles.input, { color: theme.foreground }]}
          textAlignVertical="center"
          value={value}
        />

        <ComposerAction
          label="语音输入"
          onPress={() => {
            void lightTap();
            onPressVoice();
          }}
          selected={isListeningVoice}
        >
          <View style={styles.voiceBtn}>
            <MaterialCommunityIcons
              color={isListeningVoice ? theme.danger : theme.mutedForeground}
              name={isListeningVoice ? "microphone" : "microphone-outline"}
              size={20}
            />
          </View>
        </ComposerAction>

        {isStreaming ? (
          <ComposerAction label="停止生成" onPress={onStop}>
            <View style={[styles.sendBtn, { backgroundColor: theme.danger }]}>
              <MaterialCommunityIcons color="#FFFFFF" name="stop" size={18} />
            </View>
          </ComposerAction>
        ) : (
          <ComposerAction
            disabled={!canSend}
            label="发送消息"
            onPress={onSend}
          >
            <View
              style={[
                styles.sendBtn,
                {
                  backgroundColor: canSend ? theme.primary : theme.surfaceHover,
                  borderColor: canSend ? theme.primary : theme.borderStrong,
                  borderWidth: canSend ? 0 : StyleSheet.hairlineWidth,
                },
              ]}
            >
              <MaterialCommunityIcons
                color={canSend ? theme.primaryForeground : theme.mutedForeground}
                name="arrow-up"
                size={18}
              />
            </View>
          </ComposerAction>
        )}
      </View>

      <ActionMenuModal
        items={[
          {
            id: "camera",
            label: isVisionEnabled
              ? "拍照并发送图片"
              : "拍照并发送图片（当前模型不支持视觉）",
            icon: "camera-outline",
            onPress: onPickCamera,
          },
          {
            id: "gallery",
            label: isVisionEnabled
              ? "从相册选择图片（支持多选）"
              : "从相册选择图片（当前模型不支持视觉）",
            icon: "image-multiple-outline",
            onPress: onPickGallery,
          },
          {
            id: "doc",
            label: "上传文档到当前会话（PDF/TXT/MD 等）",
            icon: "file-upload-outline",
            onPress: onPickDocument,
          },
        ]}
        onClose={() => setAttachMenuOpen(false)}
        theme={theme}
        title="添加多模态附件"
        visible={attachMenuOpen}
      />
    </View>
  );
}

type ComposerActionProps = {
  label: string;
  onPress: () => void;
  children: ReactNode;
  disabled?: boolean;
  selected?: boolean;
};

/**
 * Composer 主操作的统一触控盒：视觉尺寸仍由 children 决定（34px 圆形 / 20px 图标），
 * 但布局盒固定 44×44，且与相邻操作保持 8px token 间隔，不使用相互重叠的 hitSlop。
 */
export function ComposerAction({
  label,
  onPress,
  children,
  disabled,
  selected,
}: ComposerActionProps) {
  const accessibilityState: { disabled?: boolean; selected?: boolean } = {};
  if (typeof disabled === "boolean") accessibilityState.disabled = disabled;
  if (typeof selected === "boolean") accessibilityState.selected = selected;

  return (
    <Pressable
      accessibilityLabel={label}
      accessibilityRole="button"
      {...(Object.keys(accessibilityState).length > 0 ? { accessibilityState } : {})}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.touchTarget,
        pressed && !disabled ? styles.pressed : null,
      ]}
    >
      {children}
    </Pressable>
  );
}

function ComposerChip({
  label,
  accessibilityLabel,
  icon,
  active,
  muted = false,
  onPress,
  theme,
}: {
  label: string;
  accessibilityLabel?: string;
  icon: keyof typeof MaterialCommunityIcons.glyphMap;
  active: boolean;
  muted?: boolean;
  onPress: () => void;
  theme: AppTheme;
}) {
  return (
    <Pressable
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityRole="button"
      accessibilityState={{ selected: active, disabled: muted }}
      onPress={onPress}
      style={[
        styles.chip,
        {
          backgroundColor: active ? theme.primarySurface : theme.surfaceSubtle,
          borderColor: active ? theme.primary : theme.border,
          opacity: muted && !active ? 0.52 : 1,
        },
      ]}
    >
      <MaterialCommunityIcons
        color={active ? theme.signalText : theme.mutedForeground}
        name={icon}
        size={13}
      />
      <Text
        numberOfLines={1}
        style={[
          styles.chipText,
          { color: active ? theme.signalText : theme.mutedForeground },
        ]}
      >
        {label}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  wrapper: {
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingTop: spacing.sm,
    rowGap: 8,
  },
  replyBanner: {
    alignItems: "center",
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 6,
    flexDirection: "row",
    minHeight: 44,
    paddingLeft: 10,
    paddingRight: 2,
  },
  replyText: {
    flex: 1,
    fontSize: 12,
  },
  replyCloseBtn: {
    alignItems: "center",
    height: 44,
    justifyContent: "center",
    width: 44,
  },
  attachmentStrip: {
    alignItems: "center",
    columnGap: 8,
    flexDirection: "row",
    paddingVertical: 2,
  },
  thumbWrap: {
    position: "relative",
  },
  thumbImg: {
    borderRadius: radii.sm,
    height: 56,
    width: 56,
  },
  thumbRemove: {
    alignItems: "center",
    borderRadius: radii.pill,
    height: 18,
    justifyContent: "center",
    position: "absolute",
    right: -4,
    top: -4,
    width: 18,
  },
  docChip: {
    alignItems: "center",
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 6,
    flexDirection: "row",
    maxWidth: 190,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  docChipText: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: "500",
  },
  capabilityBar: {
    alignItems: "center",
    columnGap: 6,
    flexDirection: "row",
  },
  chipScroll: {
    flex: 1,
  },
  chipRow: {
    alignItems: "center",
    columnGap: 5,
    flexDirection: "row",
    paddingRight: 2,
  },
  toolsFixedWrap: {
    flexShrink: 0,
  },
  chip: {
    alignItems: "center",
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 4,
    flexDirection: "row",
    paddingHorizontal: 9,
    paddingVertical: 5,
  },
  chipText: {
    fontSize: 12,
    fontWeight: "600",
  },
  inputBox: {
    alignItems: "center",
    borderRadius: radii.lg,
    borderWidth: 1,
    columnGap: 4,
    flexDirection: "row",
    paddingHorizontal: 6,
    paddingVertical: 4,
  },
  /** 视觉保持 34px 圆形，但每个主操作获得 44×44 的实际布局盒，单行与多行均与输入区垂直居中对齐。 */
  touchTarget: {
    alignItems: "center",
    height: 44,
    justifyContent: "center",
    width: 44,
  },
  pressed: {
    opacity: 0.72,
  },
  roundIconBtn: {
    alignItems: "center",
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    height: 34,
    justifyContent: "center",
    width: 34,
  },
  input: {
    flex: 1,
    fontSize: 15,
    includeFontPadding: false,
    lineHeight: 20,
    maxHeight: 120,
    minHeight: 44,
    paddingBottom: Platform.OS === "ios" ? 12 : 10,
    paddingHorizontal: 2,
    paddingTop: Platform.OS === "ios" ? 12 : 10,
  },
  voiceBtn: {
    alignItems: "center",
    height: 34,
    justifyContent: "center",
    width: 34,
  },
  sendBtn: {
    alignItems: "center",
    borderRadius: radii.pill,
    height: 34,
    justifyContent: "center",
    width: 34,
  },
});
