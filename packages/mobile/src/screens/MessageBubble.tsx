import { MaterialCommunityIcons } from "@expo/vector-icons";
import * as Clipboard from "expo-clipboard";
import { useEffect, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Linking,
  Pressable,
  Share,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { formatAssistantName } from "../branding";
import type { ChatMessage } from "../chat-types";
import { ResearchPlanApprovalCard } from "../components/chat/ResearchPlanApprovalCard";
import { RichMarkdown } from "../components/chat/RichMarkdown";
import {
  extractSelectableMessageText,
  resolveSelectionColor,
  TextSelectionModal,
} from "../components/chat/TextSelectionModal";
import { ActionMenuModal, type ActionMenuItem } from "../components/ui/UiPrimitives";
import { lightTap, successTap } from "../native/haptics";
import type { AppTheme } from "../theme/tokens";
import { radii, spacing } from "../theme/tokens";
import { shouldAttachImageAuthHeader } from "../utils/image-auth";
import { CotTimeline } from "./CotTimeline";
import { contentToText } from "./chat-message-utils";
import { buildCompressedGroupView, formatMessageTime } from "./cot-timeline-model";

export type MessageBubbleProps = {
  message: ChatMessage;
  endpoint: string;
  theme: AppTheme;
  brandName?: string | null;
  onRetry?: (message: ChatMessage) => void;
  onReply?: (message: ChatMessage) => void;
  onPreviewImage?: (uri: string) => void;
  authToken?: string | null;
  defaultCotExpanded?: boolean;
  isLoadingDetail?: boolean;
  onRequestDetail?: (message: ChatMessage) => Promise<void> | void;
  canStopTools?: boolean;
  onStopTools?: () => void;
  onResearchPlanDecision?: (
    toolCallId: string,
    decision: "approve" | "adjust" | "cancel" | "continue",
    feedback?: string,
  ) => Promise<unknown>;
};

function resolveImageUri(src: string, endpoint: string): string {
  if (/^(https?:|data:|file:)/i.test(src)) {
    return src;
  }
  const cleanEndpoint = endpoint.replace(/\/+$/, "");
  const cleanSrc = src.startsWith("/") ? src : `/${src}`;
  return `${cleanEndpoint}${cleanSrc}`;
}

function formatDurationMs(ms?: number | null): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(ms >= 10000 ? 0 : 1)}s`;
}

function formatBytes(bytes?: number | null): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "--";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function buildMetricsSummary(message: ChatMessage): string[] {
  const parts: string[] = [];
  const timeStr = formatMessageTime(message.createdAt);
  if (timeStr) parts.push(timeStr);

  const dur = formatDurationMs(message.metrics?.responseTimeMs);
  if (dur) parts.push(dur);

  const tps = message.metrics?.tokensPerSecond;
  if (typeof tps === "number" && Number.isFinite(tps) && tps > 0) {
    parts.push(`${tps >= 10 ? tps.toFixed(0) : tps.toFixed(1)} tok/s`);
  }

  const totalTokens = message.usage?.total_tokens;
  if (typeof totalTokens === "number" && Number.isFinite(totalTokens) && totalTokens > 0) {
    parts.push(`${totalTokens.toLocaleString()} tokens`);
  }
  return parts;
}

function AspectAwareImage({
  uri,
  authToken,
  endpoint,
  initialWidth,
  initialHeight,
  fallbackText,
  theme,
  onPress,
}: {
  uri: string;
  authToken?: string | null;
  endpoint: string;
  initialWidth?: number | null;
  initialHeight?: number | null;
  fallbackText?: string;
  theme: AppTheme;
  onPress?: () => void;
}) {
  const defaultRatio =
    initialWidth && initialHeight && initialWidth > 0 && initialHeight > 0
      ? Math.min(2.4, Math.max(0.55, initialWidth / initialHeight))
      : 4 / 3;
  const [aspectRatio, setAspectRatio] = useState(defaultRatio);
  const [status, setStatus] = useState<"loading" | "loaded" | "error">("loading");
  const [reloadNonce, setReloadNonce] = useState(0);

  // 只有与配置站点同源（协议 + 主机 + 端口）的远程图片才带 bearer，不再按字符串前缀放行。
  const headers =
    authToken && shouldAttachImageAuthHeader(uri, endpoint)
      ? { Authorization: `Bearer ${authToken}` }
      : undefined;

  if (status === "error") {
    return (
      <Pressable
        accessibilityLabel="重新加载图片"
        accessibilityRole="button"
        onPress={() => {
          setStatus("loading");
          setReloadNonce((n) => n + 1);
        }}
        style={[styles.imageFallbackBox, { backgroundColor: theme.surfaceSubtle }]}
      >
        <MaterialCommunityIcons
          color={theme.tertiaryForeground}
          name="image-broken-variant"
          size={24}
        />
        <Text numberOfLines={2} style={[styles.imageFallbackText, { color: theme.mutedForeground }]}>
          {fallbackText || "图片加载失败，点击重试"}
        </Text>
      </Pressable>
    );
  }

  return (
    <Pressable accessibilityRole="imagebutton" onPress={onPress} style={styles.aspectImageStage}>
      <Image
        key={`${uri}:${reloadNonce}`}
        onError={() => setStatus("error")}
        onLoad={(event) => {
          setStatus("loaded");
          const w = event.nativeEvent?.source?.width;
          const h = event.nativeEvent?.source?.height;
          if (w && h && w > 0 && h > 0) {
            setAspectRatio(Math.min(2.4, Math.max(0.55, w / h)));
          }
        }}
        resizeMode="contain"
        source={headers ? { uri, headers } : { uri }}
        style={[styles.generatedImg, { aspectRatio }]}
      />
      {status === "loading" ? (
        <View pointerEvents="none" style={styles.imageLoadingOverlay}>
          <ActivityIndicator color={theme.primary} size="small" />
        </View>
      ) : null}
    </Pressable>
  );
}

function CompressedGroupCard({
  message,
  theme,
}: {
  message: ChatMessage;
  theme: AppTheme;
}) {
  const view = buildCompressedGroupView({
    compressedMessages: message.compressedMessages,
    metadata: message.metadata,
    expanded: message.expanded,
  });
  const summary = contentToText(message.content).trim();
  // 初始展开态来自后端压缩组投影（Web 用 body.expanded ?? meta.expanded）；
  // 展开/收起仍是本地操作，不写远端、不改写上下文。切换消息时按该组状态重新初始化。
  const { initialExpanded } = view;
  const [expanded, setExpanded] = useState(initialExpanded);
  const groupKey = message.messageGroupId ?? message.id;
  // 压缩摘要本身就是「历史摘要」，任何状态下都应可选可复制，不再跟着展开态开关。
  const selectionColor = resolveSelectionColor(theme);
  useEffect(() => {
    setExpanded(initialExpanded);
  }, [groupKey, initialExpanded]);

  return (
    <View
      style={[
        styles.compressedCard,
        { backgroundColor: theme.surfaceSubtle, borderColor: theme.borderStrong },
      ]}
    >
      <Pressable
        accessibilityHint={expanded ? "收起被压缩的历史消息" : "查看被压缩的历史消息"}
        accessibilityLabel="上下文压缩摘要"
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => {
          void lightTap();
          setExpanded((prev) => !prev);
        }}
        style={styles.compressedHeader}
      >
        <View style={styles.compressedTitleRow}>
          <MaterialCommunityIcons color={theme.signalText} name="archive-outline" size={16} />
          <Text style={[styles.compressedTitle, { color: theme.foreground }]}>
            上下文压缩摘要
          </Text>
          <View style={[styles.compressedBadge, { backgroundColor: theme.primarySurface }]}>
            <Text style={[styles.compressedBadgeText, { color: theme.signalText }]}>
              {view.count > 0 ? `${view.count} 条历史` : "摘要"}
            </Text>
          </View>
        </View>
        <MaterialCommunityIcons
          color={theme.tertiaryForeground}
          name={expanded ? "chevron-up" : "chevron-down"}
          size={18}
        />
      </Pressable>

      {summary ? (
        <Text
          numberOfLines={expanded ? undefined : 3}
          selectable
          selectionColor={selectionColor}
          style={[styles.compressedSummary, { color: theme.mutedForeground }]}
        >
          {summary}
        </Text>
      ) : null}

      {expanded && view.items.length > 0 ? (
        <View style={[styles.compressedHistory, { borderTopColor: theme.border }]}>
          {view.items.map((item, idx) => (
            <View
              key={item.key}
              style={[
                styles.compressedItem,
                idx > 0 ? { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.border } : null,
              ]}
            >
              <Text style={[styles.compressedItemMeta, { color: theme.tertiaryForeground }]}>
                {item.roleLabel}
                {item.timeLabel ? ` · ${item.timeLabel}` : ""}
              </Text>
              <Text
                selectable
                selectionColor={selectionColor}
                style={[styles.compressedItemText, { color: theme.foreground }]}
              >
                {item.content}
              </Text>
            </View>
          ))}
        </View>
      ) : null}
    </View>
  );
}

export function MessageBubble({
  message,
  endpoint,
  theme,
  brandName = null,
  onRetry,
  onReply,
  onPreviewImage,
  authToken,
  defaultCotExpanded = false,
  isLoadingDetail,
  onRequestDetail,
  canStopTools,
  onStopTools,
  onResearchPlanDecision,
}: MessageBubbleProps) {
  const [menuOpen, setMenuOpen] = useState(false);
  const [selectTextOpen, setSelectTextOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  if (message.role === "compressedGroup") {
    return <CompressedGroupCard message={message} theme={theme} />;
  }

  const isUser = message.role === "user";
  const isSystem = message.role === "system";
  const isStreaming = message.streamStatus === "streaming";
  const text = contentToText(message.content);
  // 有富消息图片时正文可能只存在 richPayload.parts 里，复制/选择都走这份合并文本。
  const selectableText = extractSelectableMessageText(message);
  const selectionColor = resolveSelectionColor(theme);
  const reasoning = typeof message.reasoning === "string" ? message.reasoning : "";
  const toolEvents = message.toolEvents ?? [];
  const hasTimeline =
    reasoning.trim().length > 0 ||
    toolEvents.length > 0 ||
    Boolean(isLoadingDetail) ||
    (typeof message.reasoningDurationSeconds === "number" &&
      message.reasoningDurationSeconds > 0);
  const userImages = Array.isArray(message.images) ? message.images : [];
  const generatedImages = Array.isArray(message.generatedImages) ? message.generatedImages : [];
  const artifacts = Array.isArray(message.artifacts) ? message.artifacts : [];
  const richPayload =
    message.richPayload &&
    Array.isArray(message.richPayload.parts) &&
    message.richPayload.parts.length > 0
      ? message.richPayload
      : null;

  const handleCopyAll = async () => {
    if (!selectableText) return;
    await Clipboard.setStringAsync(selectableText);
    await successTap();
    setCopied(true);
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    copyTimerRef.current = setTimeout(() => setCopied(false), 1600);
  };

  const handleShare = async () => {
    if (!selectableText) return;
    await lightTap();
    try {
      await Share.share({ message: selectableText });
    } catch {}
  };

  const menuItems: ActionMenuItem[] = [
    ...(selectableText
      ? [
          {
            id: "copy",
            label: "复制消息内容",
            icon: "content-copy" as const,
            onPress: () => void handleCopyAll(),
          },
          {
            id: "select-text",
            label: "选择部分文字",
            icon: "select" as const,
            onPress: () => {
              void lightTap();
              setSelectTextOpen(true);
            },
          },
        ]
      : []),
    ...(onReply
      ? [
          {
            id: "reply",
            label: "引用回复",
            icon: "reply-outline" as const,
            onPress: () => {
              void lightTap();
              onReply(message);
            },
          },
        ]
      : []),
    ...(!isUser && onRetry && typeof message.id === "number"
      ? [
          {
            id: "retry",
            label: "重新生成回复",
            icon: "refresh" as const,
            onPress: () => {
              void lightTap();
              onRetry(message);
            },
          },
        ]
      : []),
    ...(selectableText
      ? [
          {
            id: "share",
            label: "系统分享",
            icon: "share-variant-outline" as const,
            onPress: () => void handleShare(),
          },
        ]
      : []),
  ];

  const userTime = formatMessageTime(message.createdAt);

  if (isUser) {
    return (
      <View style={styles.userRow}>
        <View
          style={[
            styles.userBubble,
            {
              backgroundColor: theme.userBubble,
              borderColor: theme.border,
            },
          ]}
        >
          {userImages.length > 0 ? (
            <View style={styles.thumbGrid}>
              {userImages.map((img, idx) => {
                const uri = resolveImageUri(img, endpoint);
                const headers =
                  authToken && shouldAttachImageAuthHeader(uri, endpoint)
                    ? { Authorization: `Bearer ${authToken}` }
                    : undefined;
                return (
                  <Pressable key={idx} onPress={() => onPreviewImage?.(uri)}>
                    <Image
                      source={headers ? { uri, headers } : { uri }}
                      style={styles.userThumb}
                    />
                  </Pressable>
                );
              })}
            </View>
          ) : null}
          {text ? (
            <Text
              selectable
              selectionColor={selectionColor}
              style={[styles.userText, { color: theme.foreground }]}
            >
              {text}
            </Text>
          ) : null}
        </View>

        <View style={styles.userMetaRow}>
          {userTime ? (
            <Text style={[styles.metaText, { color: theme.tertiaryForeground }]}>{userTime}</Text>
          ) : null}
          {selectableText ? (
            <Pressable
              accessibilityLabel={copied ? "已复制" : "复制用户消息"}
              accessibilityRole="button"
              hitSlop={6}
              onPress={handleCopyAll}
              style={styles.userActionBtn}
            >
              <MaterialCommunityIcons
                color={copied ? theme.success : theme.tertiaryForeground}
                name={copied ? "check" : "content-copy"}
                size={14}
              />
            </Pressable>
          ) : null}
          {selectableText ? (
            <Pressable
              accessibilityLabel="选择部分文字"
              accessibilityRole="button"
              hitSlop={6}
              onPress={() => {
                void lightTap();
                setSelectTextOpen(true);
              }}
              style={styles.userActionBtn}
            >
              <MaterialCommunityIcons color={theme.tertiaryForeground} name="select" size={15} />
            </Pressable>
          ) : null}
          {menuItems.length > 0 ? (
            <Pressable
              accessibilityLabel="更多消息操作"
              accessibilityRole="button"
              hitSlop={6}
              onPress={() => {
                void lightTap();
                setMenuOpen(true);
              }}
              style={styles.userActionBtn}
            >
              <MaterialCommunityIcons color={theme.tertiaryForeground} name="dots-horizontal" size={16} />
            </Pressable>
          ) : null}
        </View>

        <ActionMenuModal
          items={menuItems}
          onClose={() => setMenuOpen(false)}
          theme={theme}
          title="消息操作"
          visible={menuOpen}
        />

        {selectableText ? (
          <TextSelectionModal
            onClose={() => setSelectTextOpen(false)}
            text={selectableText}
            theme={theme}
            title="选择用户消息文字"
            visible={selectTextOpen}
          />
        ) : null}
      </View>
    );
  }

  const richHasTextPart = Boolean(
    richPayload?.parts.some((part) => part.type === "text" && part.text.trim().length > 0),
  );
  const richHasImagePart = Boolean(richPayload?.parts.some((part) => part.type === "image"));
  const metricParts = !isStreaming ? buildMetricsSummary(message) : [];

  return (
    <View style={styles.assistantWrap}>
      <View style={styles.assistantHeader}>
        <View style={styles.assistantHeaderLeft}>
          <View style={[styles.avatar, { backgroundColor: theme.avatarBackground }]}>
            <Text style={[styles.avatarLabel, { color: theme.signalText }]}>
              {isSystem ? "SYS" : "AI"}
            </Text>
          </View>
          <Text numberOfLines={1} style={[styles.roleText, { color: theme.mutedForeground }]}>
            {isSystem ? "系统提示" : formatAssistantName(brandName)}
          </Text>
          {isStreaming ? <ActivityIndicator color={theme.primary} size="small" /> : null}
        </View>

        <View style={styles.assistantHeaderRight}>
          {menuItems.length > 0 ? (
            <Pressable
              accessibilityLabel="更多消息操作"
              accessibilityRole="button"
              hitSlop={6}
              onPress={() => {
                void lightTap();
                setMenuOpen(true);
              }}
              style={styles.headerMoreBtn}
            >
              <MaterialCommunityIcons color={theme.tertiaryForeground} name="dots-horizontal" size={18} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* 深度研究计划审批：只有调用方接管决策时才挂载，审批按钮只在卡片里出现一次。 */}
      {onResearchPlanDecision ? (
        <ResearchPlanApprovalCard
          events={toolEvents}
          onDecision={onResearchPlanDecision}
          theme={theme}
        />
      ) : null}

      {hasTimeline ? (
        <CotTimeline
          autoRequestDetail={!message.streamedLocally}
          canStopTools={canStopTools}
          defaultExpanded={defaultCotExpanded}
          isLoadingDetail={isLoadingDetail}
          isStreaming={isStreaming}
          onRequestDetail={onRequestDetail ? () => onRequestDetail(message) : undefined}
          onStopTools={onStopTools}
          reasoningDurationSeconds={message.reasoningDurationSeconds}
          reasoningRaw={reasoning}
          theme={theme}
          toolEvents={toolEvents}
        />
      ) : null}

      {richPayload ? (
        <View style={styles.richPartsWrap}>
          {!richHasTextPart && text ? (
            <RichMarkdown
              authToken={authToken}
              endpoint={endpoint}
              onPreviewImage={onPreviewImage}
              text={text}
              theme={theme}
            />
          ) : null}
          {richPayload.parts.map((part, idx) => {
            if (part.type === "text") {
              if (!part.text.trim()) return null;
              return (
                <RichMarkdown
                  key={`rich-text-${idx}`}
                  authToken={authToken}
                  endpoint={endpoint}
                  onPreviewImage={onPreviewImage}
                  text={part.text}
                  theme={theme}
                />
              );
            }
            const imgPart = part;
            const uri = resolveImageUri(imgPart.url, endpoint);
            return (
              <View
                key={`rich-img-${idx}`}
                style={[
                  styles.generatedCard,
                  { backgroundColor: theme.surface, borderColor: theme.border },
                ]}
              >
                <AspectAwareImage
                  authToken={authToken}
                  endpoint={endpoint}
                  fallbackText={imgPart.alt || imgPart.title}
                  initialHeight={imgPart.height}
                  initialWidth={imgPart.width}
                  onPress={() => onPreviewImage?.(uri)}
                  theme={theme}
                  uri={uri}
                />
                <View style={styles.generatedCaptionRow}>
                  <MaterialCommunityIcons color={theme.signalText} name="image-outline" size={14} />
                  <Text numberOfLines={1} style={[styles.generatedCaption, { color: theme.signalText }]}>
                    {imgPart.title || imgPart.alt || "点击全屏预览 / 保存到相册"}
                  </Text>
                  {imgPart.sourceLabel ? (
                    <View style={[styles.sourceBadge, { backgroundColor: theme.primarySurface }]}>
                      <Text style={[styles.sourceBadgeText, { color: theme.signalText }]}>
                        {imgPart.sourceLabel}
                      </Text>
                    </View>
                  ) : null}
                </View>
              </View>
            );
          })}
        </View>
      ) : text ? (
        <RichMarkdown
          authToken={authToken}
          endpoint={endpoint}
          onPreviewImage={onPreviewImage}
          text={text}
          theme={theme}
        />
      ) : isStreaming ? (
        <Text style={[styles.placeholderText, { color: theme.tertiaryForeground }]}>
          {hasTimeline ? "正在整理回复…" : "正在生成…"}
        </Text>
      ) : null}

      {!richHasImagePart && generatedImages.length > 0 ? (
        <View style={styles.generatedGrid}>
          {generatedImages.map((img, idx) => {
            const rawUrl =
              img.url || (img.base64 ? `data:${img.mime || "image/png"};base64,${img.base64}` : "");
            if (!rawUrl) return null;
            const uri = resolveImageUri(rawUrl, endpoint);
            return (
              <View
                key={idx}
                style={[
                  styles.generatedCard,
                  { backgroundColor: theme.surface, borderColor: theme.border },
                ]}
              >
                <AspectAwareImage
                  authToken={authToken}
                  endpoint={endpoint}
                  fallbackText={img.revisedPrompt}
                  initialHeight={img.height}
                  initialWidth={img.width}
                  onPress={() => onPreviewImage?.(uri)}
                  theme={theme}
                  uri={uri}
                />
                <Pressable onPress={() => onPreviewImage?.(uri)} style={styles.generatedCaptionRow}>
                  <MaterialCommunityIcons color={theme.signalText} name="image-outline" size={14} />
                  <Text numberOfLines={1} style={[styles.generatedCaption, { color: theme.signalText }]}>
                    {img.revisedPrompt || "点击全屏预览 / 保存到相册"}
                  </Text>
                </Pressable>
              </View>
            );
          })}
        </View>
      ) : null}

      {artifacts.length > 0 ? (
        <View style={styles.artifactsList}>
          {artifacts.map((artifact) => {
            const expiresAt = artifact.expiresAt ? new Date(artifact.expiresAt) : null;
            const expired =
              Boolean(artifact.expired) ||
              (expiresAt ? !Number.isNaN(expiresAt.getTime()) && expiresAt.getTime() <= Date.now() : false);
            const downloadUri = resolveImageUri(artifact.downloadUrl, endpoint);
            return (
              <Pressable
                key={artifact.id}
                disabled={expired}
                onPress={() => {
                  if (expired) return;
                  void Linking.openURL(downloadUri).catch(() => {});
                }}
                style={[
                  styles.artifactCard,
                  { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
                ]}
              >
                <MaterialCommunityIcons
                  color={expired ? theme.tertiaryForeground : theme.signalText}
                  name="file-download-outline"
                  size={18}
                />
                <View style={styles.artifactMeta}>
                  <Text numberOfLines={1} style={[styles.artifactName, { color: theme.foreground }]}>
                    {artifact.fileName}
                  </Text>
                  <Text style={[styles.artifactSub, { color: theme.tertiaryForeground }]}>
                    {formatBytes(artifact.sizeBytes)}
                    {artifact.mimeType ? ` · ${artifact.mimeType}` : ""}
                  </Text>
                </View>
                <View
                  style={[
                    styles.artifactBadge,
                    { backgroundColor: expired ? theme.surface : theme.primarySurface },
                  ]}
                >
                  <Text
                    style={[
                      styles.artifactBadgeText,
                      { color: expired ? theme.tertiaryForeground : theme.signalText },
                    ]}
                  >
                    {expired ? "已过期" : "下载"}
                  </Text>
                </View>
              </Pressable>
            );
          })}
        </View>
      ) : null}

      {message.streamError ? (
        <View
          style={[
            styles.errorBanner,
            { backgroundColor: theme.dangerSurface, borderColor: theme.danger },
          ]}
        >
          <Text
            selectable
            selectionColor={selectionColor}
            style={[styles.errorBannerText, { color: theme.danger }]}
          >
            {message.streamError}
          </Text>
        </View>
      ) : null}

      {!isStreaming && (selectableText || onRetry || metricParts.length > 0) ? (
        <View style={styles.footerWrap}>
          {metricParts.length > 0 ? (
            <Text style={[styles.metaText, { color: theme.tertiaryForeground }]}>
              {metricParts.join(" · ")}
            </Text>
          ) : null}

          {selectableText || onRetry ? (
            <View style={styles.actionRow}>
              {selectableText ? (
                <Pressable
                  accessibilityLabel={copied ? "已复制" : "复制消息"}
                  accessibilityRole="button"
                  hitSlop={4}
                  onPress={handleCopyAll}
                  style={styles.actionChip}
                >
                  <MaterialCommunityIcons
                    color={copied ? theme.success : theme.tertiaryForeground}
                    name={copied ? "check" : "content-copy"}
                    size={15}
                  />
                  <Text
                    style={[
                      styles.actionLabel,
                      { color: copied ? theme.success : theme.tertiaryForeground },
                    ]}
                  >
                    {copied ? "已复制" : "复制"}
                  </Text>
                </Pressable>
              ) : null}
              {selectableText ? (
                <Pressable
                  accessibilityLabel="选择部分文字"
                  accessibilityRole="button"
                  hitSlop={4}
                  onPress={() => {
                    void lightTap();
                    setSelectTextOpen(true);
                  }}
                  style={styles.actionChip}
                >
                  <MaterialCommunityIcons color={theme.tertiaryForeground} name="select" size={15} />
                  <Text style={[styles.actionLabel, { color: theme.tertiaryForeground }]}>
                    选择文字
                  </Text>
                </Pressable>
              ) : null}
              {onReply ? (
                <Pressable
                  accessibilityLabel="引用消息"
                  accessibilityRole="button"
                  hitSlop={4}
                  onPress={() => {
                    void lightTap();
                    onReply(message);
                  }}
                  style={styles.actionChip}
                >
                  <MaterialCommunityIcons
                    color={theme.tertiaryForeground}
                    name="reply-outline"
                    size={15}
                  />
                  <Text style={[styles.actionLabel, { color: theme.tertiaryForeground }]}>引用</Text>
                </Pressable>
              ) : null}
              {onRetry && typeof message.id === "number" ? (
                <Pressable
                  accessibilityLabel="重新生成回复"
                  accessibilityRole="button"
                  hitSlop={4}
                  onPress={() => {
                    void lightTap();
                    onRetry(message);
                  }}
                  style={styles.actionChip}
                >
                  <MaterialCommunityIcons color={theme.tertiaryForeground} name="refresh" size={15} />
                  <Text style={[styles.actionLabel, { color: theme.tertiaryForeground }]}>重试</Text>
                </Pressable>
              ) : null}
              {selectableText ? (
                <Pressable
                  accessibilityLabel="分享消息"
                  accessibilityRole="button"
                  hitSlop={4}
                  onPress={handleShare}
                  style={styles.actionChip}
                >
                  <MaterialCommunityIcons
                    color={theme.tertiaryForeground}
                    name="share-variant-outline"
                    size={15}
                  />
                  <Text style={[styles.actionLabel, { color: theme.tertiaryForeground }]}>分享</Text>
                </Pressable>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      <ActionMenuModal
        items={menuItems}
        onClose={() => setMenuOpen(false)}
        theme={theme}
        title="消息操作"
        visible={menuOpen}
      />

      {selectableText ? (
        <TextSelectionModal
          onClose={() => setSelectTextOpen(false)}
          text={selectableText}
          theme={theme}
          title="选择消息文字"
          visible={selectTextOpen}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  userRow: {
    alignItems: "flex-end",
    rowGap: 2,
  },
  userBubble: {
    borderRadius: radii.lg,
    borderWidth: StyleSheet.hairlineWidth,
    maxWidth: "88%",
    paddingHorizontal: 14,
    paddingVertical: 10,
    rowGap: spacing.sm,
  },
  userText: {
    fontSize: 15,
    lineHeight: 22,
  },
  userMetaRow: {
    alignItems: "center",
    columnGap: 4,
    flexDirection: "row",
  },
  userActionBtn: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
    minWidth: 36,
    paddingHorizontal: 6,
  },
  thumbGrid: {
    columnGap: 6,
    flexDirection: "row",
    flexWrap: "wrap",
    rowGap: 6,
  },
  userThumb: {
    borderRadius: radii.sm,
    height: 76,
    width: 76,
  },
  assistantWrap: {
    rowGap: 10,
  },
  assistantHeader: {
    alignItems: "center",
    columnGap: 8,
    flexDirection: "row",
    justifyContent: "space-between",
    minHeight: 44,
  },
  assistantHeaderLeft: {
    alignItems: "center",
    columnGap: 8,
    flex: 1,
    flexDirection: "row",
    flexShrink: 1,
    minWidth: 0,
  },
  assistantHeaderRight: {
    alignItems: "center",
    columnGap: 6,
    flexDirection: "row",
    flexShrink: 0,
  },
  avatar: {
    alignItems: "center",
    borderRadius: radii.pill,
    height: 24,
    justifyContent: "center",
    width: 24,
  },
  avatarLabel: {
    fontSize: 10,
    fontWeight: "800",
  },
  roleText: {
    flexShrink: 1,
    fontSize: 12,
    fontWeight: "600",
  },
  headerMoreBtn: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 44,
    minWidth: 44,
  },
  placeholderText: {
    fontSize: 14,
    lineHeight: 21,
  },
  richPartsWrap: {
    rowGap: spacing.sm,
  },
  generatedGrid: {
    rowGap: spacing.sm,
  },
  generatedCard: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  aspectImageStage: {
    justifyContent: "center",
    position: "relative",
    width: "100%",
  },
  generatedImg: {
    maxHeight: 360,
    width: "100%",
  },
  imageLoadingOverlay: {
    alignItems: "center",
    bottom: 0,
    justifyContent: "center",
    left: 0,
    position: "absolute",
    right: 0,
    top: 0,
  },
  imageFallbackBox: {
    alignItems: "center",
    justifyContent: "center",
    minHeight: 110,
    padding: spacing.md,
    rowGap: 6,
  },
  imageFallbackText: {
    fontSize: 12,
    textAlign: "center",
  },
  generatedCaptionRow: {
    alignItems: "center",
    columnGap: 6,
    flexDirection: "row",
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
  },
  generatedCaption: {
    flex: 1,
    fontSize: 12,
    fontWeight: "600",
  },
  sourceBadge: {
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  sourceBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  artifactsList: {
    rowGap: spacing.xs,
  },
  artifactCard: {
    alignItems: "center",
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: spacing.sm,
    flexDirection: "row",
    minHeight: 48,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  artifactMeta: {
    flex: 1,
    rowGap: 2,
  },
  artifactName: {
    fontSize: 13,
    fontWeight: "600",
  },
  artifactSub: {
    fontSize: 11,
  },
  artifactBadge: {
    borderRadius: radii.pill,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  artifactBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  compressedCard: {
    borderRadius: radii.md,
    borderStyle: "dashed",
    borderWidth: 1,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
    rowGap: spacing.xs,
  },
  compressedHeader: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    minHeight: 44,
  },
  compressedTitleRow: {
    alignItems: "center",
    columnGap: 8,
    flex: 1,
    flexDirection: "row",
  },
  compressedTitle: {
    fontSize: 13,
    fontWeight: "700",
  },
  compressedBadge: {
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  compressedBadgeText: {
    fontSize: 11,
    fontWeight: "600",
  },
  compressedSummary: {
    fontSize: 13,
    lineHeight: 19,
  },
  compressedHistory: {
    borderTopWidth: StyleSheet.hairlineWidth,
    marginTop: 4,
    paddingTop: spacing.sm,
    rowGap: spacing.sm,
  },
  compressedItem: {
    paddingTop: spacing.xs,
    rowGap: 2,
  },
  compressedItemMeta: {
    fontSize: 11,
    fontWeight: "600",
  },
  compressedItemText: {
    fontSize: 13,
    lineHeight: 19,
  },
  errorBanner: {
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: spacing.md,
    paddingVertical: spacing.sm,
  },
  errorBannerText: {
    fontSize: 13,
    lineHeight: 19,
  },
  footerWrap: {
    rowGap: 2,
  },
  metaText: {
    fontSize: 11,
  },
  actionRow: {
    alignItems: "center",
    columnGap: 10,
    flexDirection: "row",
    flexWrap: "wrap",
  },
  actionChip: {
    alignItems: "center",
    columnGap: 4,
    flexDirection: "row",
    minHeight: 44,
    minWidth: 44,
    paddingHorizontal: 6,
  },
  actionLabel: {
    fontSize: 12,
    fontWeight: "500",
  },
});
