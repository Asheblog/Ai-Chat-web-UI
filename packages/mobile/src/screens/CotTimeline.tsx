import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  Image,
  Linking,
  Platform,
  Pressable,
  StyleSheet,
  Text,
  View,
} from "react-native";

import { buildToolStepTitle, type ToolDisplayIconKey } from "@aichat/shared/cot-timeline";
import type { ToolCallStatus } from "@aichat/shared/chat-stream-contract";
import { describeToolEvent, type ToolEvent } from "@aichat/shared/tool-events";
import type { ToolOperationRecord } from "@aichat/shared/tool-operations";

import { BottomSheetModal } from "../components/ui/UiPrimitives";
import type { AppTheme } from "../theme/tokens";
import { radii, spacing } from "../theme/tokens";
import {
  areAllItemsExpanded,
  buildCotTimelineViewModel,
  collectRecordDescendants,
  createInitialExpandState,
  extractToolDetailView,
  isSafeExternalUrl,
  resolveItemExpanded,
  resolveTimelineLevel,
  shouldRequestCotDetail,
  toggleAllItemsExpanded,
  toggleSingleItemExpanded,
  toggleTimelineCollapsed,
  truncateLinesPreview,
  type CotReasoningStep,
  type CotSummaryTone,
  type CotTimelineStep,
  type CotToolGroupStep,
  type CotToolStep,
  type NormalizedSearchHit,
  type ToolDetailView,
} from "./cot-timeline-model";

export type CotTimelineProps = {
  reasoningRaw: string;
  toolEvents: ToolEvent[];
  theme: AppTheme;
  isStreaming?: boolean;
  defaultExpanded?: boolean;
  reasoningDurationSeconds?: number | null;
  isLoadingDetail?: boolean;
  onRequestDetail?: () => Promise<void> | void;
  autoRequestDetail?: boolean;
  canStopTools?: boolean;
  onStopTools?: () => void;
};

type DetailModalSelection = {
  record: ToolOperationRecord;
  children: ToolOperationRecord[];
  parentSelection?: DetailModalSelection;
};

const INLINE_HITS_LIMIT = 3;
const INLINE_CHILDREN_LIMIT = 6;
const MONO_FONT = Platform.select({ ios: "Menlo", default: "monospace" });

export function CotTimeline({
  reasoningRaw,
  toolEvents,
  theme,
  isStreaming = false,
  defaultExpanded = false,
  reasoningDurationSeconds = null,
  isLoadingDetail = false,
  onRequestDetail,
  autoRequestDetail = true,
  canStopTools = false,
  onStopTools,
}: CotTimelineProps) {
  const viewModel = useMemo(
    () =>
      buildCotTimelineViewModel({
        reasoningRaw,
        toolEvents,
        isStreaming,
        reasoningDurationSeconds,
      }),
    [reasoningRaw, toolEvents, isStreaming, reasoningDurationSeconds],
  );

  const [expandState, setExpandState] = useState(() => createInitialExpandState());
  const [detailSelection, setDetailSelection] = useState<DetailModalSelection | null>(null);

  const level = resolveTimelineLevel(expandState, defaultExpanded);
  const isOpen = level !== "collapsed";
  const manuallyOpened = expandState.timelineLevel === "outline";

  // 回调的可用性影响是否补拉；回调身份变化本身不会开启一次新请求。
  const canRequestDetail = viewModel.hasContent && onRequestDetail != null;
  const requestDetailRef = useRef(onRequestDetail);
  useEffect(() => {
    requestDetailRef.current = onRequestDetail;
  }, [onRequestDetail]);

  // 历史消息自动展开时也需补齐详情；本地流式回复只在手动展开后补拉。
  // 同一次打开只发起一次回调，实际请求由 ChatScreen 按消息去重。
  const didRequestOnOpenRef = useRef(false);
  useEffect(() => {
    const decision = shouldRequestCotDetail({
      isOpen,
      isStreaming,
      canRequestDetail,
      autoRequestDetail,
      manuallyOpened,
      didRequestOnOpen: didRequestOnOpenRef.current,
    });
    didRequestOnOpenRef.current = decision.nextDidRequestOnOpen;
    if (decision.shouldRequest) {
      void requestDetailRef.current?.();
    }
  }, [autoRequestDetail, canRequestDetail, isOpen, isStreaming, manuallyOpened]);

  if (!viewModel.hasContent) {
    return null;
  }

  const allExpanded = areAllItemsExpanded(
    expandState,
    viewModel.expandableKeys,
    viewModel.autoExpandKeys,
    defaultExpanded,
    viewModel.reasoningKeys,
  );

  const handleToggleBar = () => {
    setExpandState((prev) => toggleTimelineCollapsed(prev, defaultExpanded).nextState);
  };

  const handleToggleAll = () => {
    setExpandState((prev) =>
      toggleAllItemsExpanded(
        prev,
        viewModel.expandableKeys,
        viewModel.autoExpandKeys,
        defaultExpanded,
        viewModel.reasoningKeys,
      ),
    );
  };

  const handleToggleStep = (key: string) => {
    setExpandState((prev) =>
      toggleSingleItemExpanded(
        prev,
        key,
        viewModel.autoExpandKeys.has(key),
        defaultExpanded,
        viewModel.reasoningKeys.has(key),
      ),
    );
  };

  // 详情始终按 record.id 从台账取全部后代：卡片、分组条目、内联子步骤三个入口
  // 得到同一份集合，多级嵌套也不会因为调用方传了空数组而丢失。
  const openDetailModal = (record: ToolOperationRecord) => {
    setDetailSelection((current) => ({
      record,
      children: collectRecordDescendants(record.id, viewModel.index),
      parentSelection: current ?? undefined,
    }));
  };

  const { summaryView } = viewModel;
  const summaryAccent = resolveSummaryToneColor(summaryView.tone, theme);

  return (
    <View style={styles.root}>
      {/* Compact ProcessSummaryBar-style collapsible pill */}
      <View
        style={[
          styles.summaryBar,
          {
            backgroundColor: theme.surfaceSubtle,
            borderColor: isOpen ? theme.borderStrong : theme.border,
          },
        ]}
      >
        <Pressable
          accessibilityHint={isOpen ? "点击收起过程时间轴" : "点击展开过程步骤与工具调用"}
          accessibilityLabel={summaryView.ariaLabel}
          accessibilityRole="button"
          accessibilityState={{ expanded: isOpen }}
          onPress={handleToggleBar}
          style={({ pressed }) => [
            styles.summaryBarMainPress,
            pressed ? { opacity: 0.78 } : null,
          ]}
        >
          <View style={styles.summaryLeading}>
            {summaryView.tone === "active" ? (
              <ActivityIndicator color={theme.primary} size="small" />
            ) : (
              <MaterialCommunityIcons
                color={summaryAccent}
                name={resolveSummaryToneIcon(summaryView.tone)}
                size={16}
              />
            )}
          </View>
          <View style={styles.summaryTextCol}>
            <Text numberOfLines={1} style={[styles.summaryHeadline, { color: theme.foreground }]}>
              {summaryView.headline}
            </Text>
            {summaryView.subline ? (
              <Text
                numberOfLines={1}
                style={[styles.summarySubline, { color: theme.tertiaryForeground }]}
              >
                {summaryView.subline}
              </Text>
            ) : null}
          </View>
        </Pressable>

        <View style={styles.summaryTrailing}>
          {canStopTools && onStopTools ? (
            <Pressable
              accessibilityLabel="停止继续调用工具"
              accessibilityRole="button"
              hitSlop={10}
              onPress={onStopTools}
              style={({ pressed }) => [
                styles.stopToolsPill,
                {
                  backgroundColor: theme.dangerSurface,
                  borderColor: theme.danger,
                  opacity: pressed ? 0.75 : 1,
                },
              ]}
            >
              <MaterialCommunityIcons color={theme.danger} name="stop-circle-outline" size={13} />
              <Text style={[styles.stopToolsText, { color: theme.danger }]}>停止工具</Text>
            </Pressable>
          ) : null}

          <Pressable
            accessibilityLabel={isOpen ? "收起过程" : "展开过程"}
            accessibilityRole="button"
            hitSlop={{ top: 12, bottom: 12, left: 8, right: 8 }}
            onPress={handleToggleBar}
            style={styles.summaryChevronBtn}
          >
            <Text style={[styles.summaryActionText, { color: theme.mutedForeground }]}>
              {isOpen ? "收起" : "过程"}
            </Text>
            <MaterialCommunityIcons
              color={theme.mutedForeground}
              name={isOpen ? "chevron-up" : "chevron-down"}
              size={16}
            />
          </Pressable>
        </View>
      </View>

      {/* Expanded outline container */}
      {isOpen ? (
        <View
          style={[
            styles.outlineBox,
            { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
          ]}
        >
          <View style={styles.outlineHeader}>
            <View style={styles.outlineHeaderLeft}>
              <MaterialCommunityIcons color={theme.signalText} name="star-four-points" size={14} />
              <Text style={[styles.outlineTitle, { color: theme.signalText }]}>
                过程步骤 · {summaryView.stepCount} 步
              </Text>
              {isLoadingDetail ? (
                <View style={styles.loadingDetailBadge}>
                  <ActivityIndicator color={theme.primary} size="small" />
                  <Text style={[styles.loadingDetailText, { color: theme.tertiaryForeground }]}>
                    同步详情…
                  </Text>
                </View>
              ) : null}
            </View>
            {viewModel.expandableKeys.length > 0 ? (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected: allExpanded }}
                hitSlop={6}
                onPress={handleToggleAll}
                style={({ pressed }) => [
                  styles.masterButton,
                  {
                    borderColor: theme.border,
                    backgroundColor: theme.surface,
                    opacity: pressed ? 0.75 : 1,
                  },
                ]}
              >
                <MaterialCommunityIcons
                  color={theme.mutedForeground}
                  name={allExpanded ? "chevron-up" : "chevron-down"}
                  size={15}
                />
                <Text style={[styles.masterButtonText, { color: theme.mutedForeground }]}>
                  {allExpanded ? "全部收起" : "全部展开"}
                </Text>
              </Pressable>
            ) : null}
          </View>

          {viewModel.steps.length === 0 ? (
            <Text style={[styles.emptyProcessText, { color: theme.tertiaryForeground }]}>
              本轮只记录了思考耗时，没有可展开的过程步骤。
            </Text>
          ) : null}

          <View style={styles.timelineList}>
            {viewModel.steps.map((step, index) => {
              const isFirst = index === 0;
              const isLast = index === viewModel.steps.length - 1;
              const dotColor = resolveStepDotColor(step, theme);
              const expanded = resolveItemExpanded(
                expandState,
                step.key,
                viewModel.autoExpandKeys.has(step.key),
                defaultExpanded,
                step.kind === "reasoning",
              );

              return (
                <View key={step.key} style={styles.nodeRow}>
                  <View style={styles.railColumn}>
                    <View
                      style={[
                        styles.railTop,
                        { backgroundColor: isFirst ? "transparent" : theme.borderStrong },
                      ]}
                    />
                    <View
                      style={[
                        styles.nodeDot,
                        { backgroundColor: dotColor, borderColor: theme.surfaceSubtle },
                      ]}
                    />
                    <View
                      style={[
                        styles.railBottom,
                        { backgroundColor: isLast ? "transparent" : theme.borderStrong },
                      ]}
                    />
                  </View>

                  <View style={[styles.nodeCardCol, !isLast ? styles.nodeCardSpacing : null]}>
                    {step.kind === "reasoning" ? (
                      <CotReasoningCard
                        expanded={expanded}
                        isStreamingTail={isStreaming && step.key === viewModel.lastReasoningKey}
                        onToggle={() => handleToggleStep(step.key)}
                        step={step}
                        theme={theme}
                      />
                    ) : step.kind === "toolGroup" ? (
                      <CotToolGroupCard
                        expanded={expanded}
                        onOpenDetail={openDetailModal}
                        onToggle={() => handleToggleStep(step.key)}
                        step={step}
                        theme={theme}
                      />
                    ) : (
                      <CotToolCard
                        expanded={expanded}
                        onOpenDetail={openDetailModal}
                        onToggle={() => handleToggleStep(step.key)}
                        step={step}
                        theme={theme}
                      />
                    )}
                  </View>
                </View>
              );
            })}
          </View>
        </View>
      ) : null}

      {/* Full Tool Result BottomSheetModal */}
      <ToolDetailModal
        onClose={() => setDetailSelection(null)}
        onOpenChild={openDetailModal}
        onReturnParent={() =>
          setDetailSelection((current) => current?.parentSelection ?? null)
        }
        selection={detailSelection}
        theme={theme}
      />
    </View>
  );
}

function CotReasoningCard({
  step,
  expanded,
  isStreamingTail,
  onToggle,
  theme,
}: {
  step: CotReasoningStep;
  expanded: boolean;
  isStreamingTail: boolean;
  onToggle: () => void;
  theme: AppTheme;
}) {
  return (
    <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.cardHeaderPress,
          pressed ? { backgroundColor: theme.surfaceHover } : null,
        ]}
      >
        <View style={styles.titleRow}>
          <MaterialCommunityIcons color={theme.warning} name="lightbulb-on-outline" size={16} />
          <View style={styles.titleWrap}>
            <Text numberOfLines={2} style={[styles.cardTitle, { color: theme.foreground }]}>
              {step.title}
            </Text>
          </View>
          <View style={styles.titleMeta}>
            <View style={[styles.statusBadge, { backgroundColor: theme.warningSurface }]}>
              <Text style={[styles.statusText, { color: theme.warning }]}>深度思考</Text>
            </View>
            {isStreamingTail ? <ActivityIndicator color={theme.primary} size="small" /> : null}
            <MaterialCommunityIcons
              color={theme.tertiaryForeground}
              name={expanded ? "chevron-up" : "chevron-down"}
              size={18}
            />
          </View>
        </View>
      </Pressable>
      {expanded ? (
        <Text
          selectable
          style={[
            styles.reasoningText,
            { borderTopColor: theme.border, color: theme.mutedForeground },
          ]}
        >
          {step.text}
        </Text>
      ) : null}
    </View>
  );
}

function CotToolCard({
  step,
  expanded,
  onToggle,
  onOpenDetail,
  theme,
}: {
  step: CotToolStep;
  expanded: boolean;
  onToggle: () => void;
  onOpenDetail: (record: ToolOperationRecord) => void;
  theme: AppTheme;
}) {
  const { record, children, title, iconKey, summaryText } = step;
  const status = record.status;
  const statusLabel = resolveStatusLabel(status);
  const titleHasUrl = title.includes("://");

  return (
    <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.cardHeaderPress,
          pressed ? { backgroundColor: theme.surfaceHover } : null,
        ]}
      >
        <View style={styles.titleRow}>
          <MaterialCommunityIcons
            color={status === "error" ? theme.danger : theme.primary}
            name={resolveIconName(iconKey)}
            size={16}
          />
          <View style={styles.titleWrap}>
            <Text
              ellipsizeMode={titleHasUrl ? "middle" : "tail"}
              numberOfLines={titleHasUrl ? 1 : 2}
              style={[styles.cardTitle, { color: theme.foreground }]}
            >
              {title}
            </Text>
          </View>
          <View style={styles.titleMeta}>
            {children.length > 0 ? (
              <View style={[styles.countBadge, { backgroundColor: theme.surfaceSubtle }]}>
                <Text style={[styles.countBadgeText, { color: theme.mutedForeground }]}>
                  {children.length} 子步
                </Text>
              </View>
            ) : null}
            <View style={[styles.statusBadge, resolveStatusStyle(status, theme)]}>
              <Text style={[styles.statusText, resolveStatusTextStyle(status, theme)]}>
                {statusLabel}
              </Text>
            </View>
            <MaterialCommunityIcons
              color={theme.tertiaryForeground}
              name={expanded ? "chevron-up" : "chevron-down"}
              size={18}
            />
          </View>
        </View>

        {summaryText && !expanded ? (
          <Text numberOfLines={2} style={[styles.summaryText, { color: theme.tertiaryForeground }]}>
            {summaryText}
          </Text>
        ) : null}
      </Pressable>

      {expanded ? (
        <View style={[styles.cardBody, { borderTopColor: theme.border }]}>
          <ToolInlinePreview
            childrenRecords={children}
            onOpenDetail={() => onOpenDetail(record)}
            onOpenChildDetail={onOpenDetail}
            record={record}
            theme={theme}
          />
        </View>
      ) : null}
    </View>
  );
}

function CotToolGroupCard({
  step,
  expanded,
  onToggle,
  onOpenDetail,
  theme,
}: {
  step: CotToolGroupStep;
  expanded: boolean;
  onToggle: () => void;
  onOpenDetail: (record: ToolOperationRecord) => void;
  theme: AppTheme;
}) {
  const statusLabel = resolveStatusLabel(step.status);

  return (
    <View style={[styles.card, { backgroundColor: theme.surface, borderColor: theme.border }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={onToggle}
        style={({ pressed }) => [
          styles.cardHeaderPress,
          pressed ? { backgroundColor: theme.surfaceHover } : null,
        ]}
      >
        {/* Top row: icon + title + count/status badge + chevron (NEVER competing horizontally with summaryText) */}
        <View style={styles.titleRow}>
          <MaterialCommunityIcons
            color={step.status === "error" ? theme.danger : theme.primary}
            name={resolveIconName(step.iconKey)}
            size={16}
          />
          <View style={styles.titleWrap}>
            <Text numberOfLines={1} style={[styles.cardTitle, { color: theme.foreground }]}>
              {step.label}
            </Text>
          </View>
          <View style={styles.titleMeta}>
            <View style={[styles.countBadge, { backgroundColor: theme.surfaceSubtle }]}>
              <Text style={[styles.countBadgeText, { color: theme.mutedForeground }]}>
                {step.items.length} 次调用
              </Text>
            </View>
            <View style={[styles.statusBadge, resolveStatusStyle(step.status, theme)]}>
              <Text style={[styles.statusText, resolveStatusTextStyle(step.status, theme)]}>
                {statusLabel}
              </Text>
            </View>
            <MaterialCommunityIcons
              color={theme.tertiaryForeground}
              name={expanded ? "chevron-up" : "chevron-down"}
              size={18}
            />
          </View>
        </View>

        {/* Summary text on its own line below, hidden when expanded */}
        {step.summaryText && !expanded ? (
          <Text numberOfLines={2} style={[styles.summaryText, { color: theme.tertiaryForeground }]}>
            {step.summaryText}
          </Text>
        ) : null}
      </Pressable>

      {expanded ? (
        <View style={[styles.cardBody, { borderTopColor: theme.border }]}>
          {step.items.map((item) => (
            <CotGroupItemRow
              key={item.record.id}
              item={item}
              onOpenDetail={onOpenDetail}
              theme={theme}
            />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function CotGroupItemRow({
  item,
  onOpenDetail,
  theme,
}: {
  item: CotToolStep;
  onOpenDetail: (record: ToolOperationRecord) => void;
  theme: AppTheme;
}) {
  const [expanded, setExpanded] = useState(false);
  const { record, children, title, iconKey, summaryText } = item;
  const titleHasUrl = title.includes("://");

  return (
    <View
      style={[
        styles.groupSubCard,
        { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded }}
        onPress={() => setExpanded((prev) => !prev)}
        style={styles.groupSubHeaderPress}
      >
        <View style={styles.titleRow}>
          <MaterialCommunityIcons
            color={record.status === "error" ? theme.danger : theme.primary}
            name={resolveIconName(iconKey)}
            size={15}
          />
          <View style={styles.titleWrap}>
            <Text
              ellipsizeMode={titleHasUrl ? "middle" : "tail"}
              numberOfLines={1}
              style={[styles.groupSubTitle, { color: theme.foreground }]}
            >
              {title}
            </Text>
          </View>
          <View style={styles.titleMeta}>
            <View style={[styles.statusBadge, resolveStatusStyle(record.status, theme)]}>
              <Text style={[styles.statusText, resolveStatusTextStyle(record.status, theme)]}>
                {resolveStatusLabel(record.status)}
              </Text>
            </View>
            <MaterialCommunityIcons
              color={theme.tertiaryForeground}
              name={expanded ? "chevron-up" : "chevron-down"}
              size={16}
            />
          </View>
        </View>
        {summaryText && !expanded ? (
          <Text numberOfLines={1} style={[styles.summaryText, { color: theme.tertiaryForeground }]}>
            {summaryText}
          </Text>
        ) : null}
      </Pressable>

      {expanded ? (
        <View style={[styles.cardBody, { borderTopColor: theme.border }]}>
          <ToolInlinePreview
            childrenRecords={children}
            onOpenChildDetail={onOpenDetail}
            onOpenDetail={() => onOpenDetail(record)}
            record={record}
            theme={theme}
          />
        </View>
      ) : null}
    </View>
  );
}

function ToolInlinePreview({
  record,
  childrenRecords,
  onOpenDetail,
  onOpenChildDetail,
  theme,
}: {
  record: ToolOperationRecord;
  childrenRecords: ToolOperationRecord[];
  onOpenDetail: () => void;
  onOpenChildDetail: (child: ToolOperationRecord) => void;
  theme: AppTheme;
}) {
  const detail = useMemo(() => extractToolDetailView(record), [record]);
  const shownChildren = childrenRecords.slice(0, INLINE_CHILDREN_LIMIT);
  const hasMoreChildren = childrenRecords.length > INLINE_CHILDREN_LIMIT;

  return (
    <View style={styles.previewWrap}>
      {detail.errorText ? <ErrorCallout errorText={detail.errorText} theme={theme} /> : null}

      <RecoveryChips detail={detail} theme={theme} />

      {detail.toolKind === "web_search" ? (
        <WebSearchInlinePreview detail={detail} theme={theme} />
      ) : detail.toolKind === "read_url" ? (
        <ReadUrlInlinePreview detail={detail} theme={theme} />
      ) : detail.toolKind === "python_runner" ? (
        <PythonInlinePreview detail={detail} theme={theme} />
      ) : (
        <GenericInlinePreview detail={detail} theme={theme} />
      )}

      {shownChildren.length > 0 ? (
        <View style={styles.childrenBox}>
          <Text style={[styles.sectionLabel, { color: theme.mutedForeground }]}>
            子步骤（{childrenRecords.length}）
          </Text>
          <View style={styles.childrenList}>
            {shownChildren.map((child) => (
              <ChildSubStepRow
                key={child.id}
                child={child}
                onPress={() => onOpenChildDetail(child)}
                theme={theme}
              />
            ))}
          </View>
          {hasMoreChildren ? (
            <Text style={[styles.moreHint, { color: theme.tertiaryForeground }]}>
              还有 {childrenRecords.length - INLINE_CHILDREN_LIMIT} 个子步骤，可在完整详情中查看
            </Text>
          ) : null}
        </View>
      ) : null}

      <Pressable
        accessibilityRole="button"
        hitSlop={4}
        onPress={onOpenDetail}
        style={({ pressed }) => [
          styles.detailButton,
          {
            backgroundColor: pressed ? theme.surfaceHover : theme.surfaceSubtle,
            borderColor: theme.border,
          },
        ]}
      >
        <MaterialCommunityIcons color={theme.signalText} name="arrow-expand" size={14} />
        <Text style={[styles.detailButtonText, { color: theme.signalText }]}>
          查看完整详情
        </Text>
      </Pressable>
    </View>
  );
}

function ErrorCallout({ errorText, theme }: { errorText: string; theme: AppTheme }) {
  return (
    <View
      style={[
        styles.errorBox,
        { backgroundColor: theme.dangerSurface, borderColor: theme.danger },
      ]}
    >
      <MaterialCommunityIcons color={theme.danger} name="alert-circle-outline" size={16} />
      <Text selectable style={[styles.errorText, { color: theme.danger }]}>
        {errorText}
      </Text>
    </View>
  );
}

function RecoveryChips({ detail, theme }: { detail: ToolDetailView; theme: AppTheme }) {
  const chips: Array<{ label: string; tone: "warning" | "neutral" }> = [];
  if (detail.relation === "orphan") chips.push({ label: "归属未知", tone: "warning" });
  if (detail.relation === "ambiguous") chips.push({ label: "父调用歧义", tone: "warning" });
  if (detail.recovery.fallbackUsed) {
    chips.push({ label: `降级为 ${detail.recovery.fallbackUsed}`, tone: "warning" });
  } else if (detail.degraded) {
    chips.push({ label: "结果降级", tone: "warning" });
  }
  if (detail.truncated) chips.push({ label: "结果被截断", tone: "neutral" });
  if (detail.recovery.attempts !== undefined) {
    chips.push({ label: `尝试 ${detail.recovery.attempts} 次`, tone: "neutral" });
  }

  if (chips.length === 0) return null;

  return (
    <View style={styles.chipRow}>
      {chips.map((chip) => (
        <View
          key={chip.label}
          style={[
            styles.metaChip,
            {
              backgroundColor:
                chip.tone === "warning" ? theme.warningSurface : theme.surfaceSubtle,
              borderColor: theme.border,
            },
          ]}
        >
          <Text
            style={[
              styles.metaChipText,
              { color: chip.tone === "warning" ? theme.warning : theme.mutedForeground },
            ]}
          >
            {chip.label}
          </Text>
        </View>
      ))}
    </View>
  );
}

function WebSearchInlinePreview({ detail, theme }: { detail: ToolDetailView; theme: AppTheme }) {
  if (detail.isImageSearch && detail.webSearchHits.length === 0) {
    return (
      <Text style={[styles.hitEmptyText, { color: theme.mutedForeground }]}>
        未找到匹配图片
      </Text>
    );
  }
  if (detail.webSearchHits.length === 0) {
    return <GenericInlinePreview detail={detail} theme={theme} />;
  }

  const hits = detail.webSearchHits.slice(0, INLINE_HITS_LIMIT);
  return (
    <View style={styles.sectionBlock}>
      <Text style={[styles.sectionLabel, { color: theme.mutedForeground }]}>
        搜索结果（共 {detail.webSearchHits.length} 条）
      </Text>
      {detail.isImageSearch ? (
        <Text style={[styles.hitNoticeText, { color: theme.mutedForeground }]}>
          部分图片为临时外链（有效期 7 天），过期后可直接访问来源页。
        </Text>
      ) : null}
      <View style={styles.hitsList}>
        {hits.map((hit, idx) => (
          <SearchHitCard
            key={`${hit.url || hit.title}-${idx}`}
            hit={hit}
            isImageSearch={detail.isImageSearch}
            showFullSnippet={false}
            theme={theme}
          />
        ))}
      </View>
    </View>
  );
}

function collectHitImageCandidates(hit: NormalizedSearchHit): string[] {
  const raw = [hit.thumbnailUrl, hit.imageUrl, hit.originImageUrl];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of raw) {
    if (!isSafeExternalUrl(item)) continue;
    const trimmed = item!.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

function HitThumbnail({
  candidates,
  alt,
  theme,
}: {
  candidates: string[];
  alt: string;
  theme: AppTheme;
}) {
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  const activeSrc = candidates[candidateIndex];
  if (failed || !activeSrc) {
    return (
      <View
        accessibilityRole="image"
        accessibilityLabel={`预览已过期或无法加载：${alt}`}
        style={[
          styles.hitThumbFallback,
          { backgroundColor: theme.surface, borderColor: theme.border },
        ]}
      >
        <MaterialCommunityIcons
          color={theme.tertiaryForeground}
          name="image-off-outline"
          size={18}
        />
        <Text style={[styles.hitThumbFallbackText, { color: theme.mutedForeground }]}>
          预览已过期或无法加载
        </Text>
      </View>
    );
  }
  return (
    <Image
      source={{ uri: activeSrc }}
      resizeMode="cover"
      accessibilityLabel={alt}
      style={[styles.hitThumb, { backgroundColor: theme.surface, borderColor: theme.border }]}
      onError={() => {
        if (candidateIndex + 1 < candidates.length) {
          setCandidateIndex(candidateIndex + 1);
        } else {
          setFailed(true);
        }
      }}
    />
  );
}

function SearchHitCard({
  hit,
  isImageSearch = false,
  showFullSnippet,
  theme,
}: {
  hit: NormalizedSearchHit;
  isImageSearch?: boolean;
  showFullSnippet: boolean;
  theme: AppTheme;
}) {
  const canOpen = isSafeExternalUrl(hit.url);
  const candidates = collectHitImageCandidates(hit);
  const showThumb = isImageSearch || candidates.length > 0;
  const handlePress = () => {
    if (!canOpen) return;
    Linking.openURL(hit.url).catch(() => {});
  };

  return (
    <Pressable
      accessibilityRole={canOpen ? "link" : undefined}
      disabled={!canOpen}
      onPress={handlePress}
      style={({ pressed }) => [
        styles.hitCard,
        {
          backgroundColor: pressed && canOpen ? theme.surfaceHover : theme.surfaceSubtle,
          borderColor: theme.border,
        },
      ]}
    >
      {showThumb ? (
        <HitThumbnail
          key={candidates.join("|")}
          candidates={candidates}
          alt={hit.imageAlt || hit.title || "搜索结果图片"}
          theme={theme}
        />
      ) : null}
      <View style={styles.hitTitleRow}>
        <Text numberOfLines={2} style={[styles.hitTitle, { color: theme.foreground }]}>
          {hit.title}
        </Text>
        {canOpen ? (
          <MaterialCommunityIcons color={theme.signalText} name="open-in-new" size={14} />
        ) : null}
      </View>
      {hit.url ? (
        <Text
          ellipsizeMode="middle"
          numberOfLines={1}
          style={[styles.hitUrl, { color: theme.signalText }]}
        >
          {hit.host ? `${hit.host} · ${hit.url}` : hit.url}
        </Text>
      ) : null}
      {hit.snippet ? (
        <Text
          numberOfLines={showFullSnippet ? undefined : 2}
          style={[styles.hitSnippet, { color: theme.mutedForeground }]}
        >
          {hit.snippet}
        </Text>
      ) : null}
    </Pressable>
  );
}

function ReadUrlInlinePreview({ detail, theme }: { detail: ToolDetailView; theme: AppTheme }) {
  const info = detail.readUrl;
  if (!info || (!info.title && !info.url && !info.excerpt)) {
    return <GenericInlinePreview detail={detail} theme={theme} />;
  }

  const canOpen = isSafeExternalUrl(info.url);
  const excerptPreview = info.excerpt ? truncateLinesPreview(info.excerpt, 5, 320).preview : null;
  const metaParts: string[] = [];
  if (info.siteName) metaParts.push(info.siteName);
  if (info.wordCount !== null) metaParts.push(`${info.wordCount} 字`);

  return (
    <View style={styles.sectionBlock}>
      {info.title ? (
        <Text numberOfLines={2} style={[styles.readTitle, { color: theme.foreground }]}>
          {info.title}
        </Text>
      ) : null}
      {info.url ? (
        <Pressable
          accessibilityRole={canOpen ? "link" : undefined}
          disabled={!canOpen}
          onPress={() => {
            if (canOpen && info.url) {
              Linking.openURL(info.url).catch(() => {});
            }
          }}
          style={styles.urlRow}
        >
          <MaterialCommunityIcons color={theme.signalText} name="link-variant" size={14} />
          <Text
            ellipsizeMode="middle"
            numberOfLines={1}
            style={[styles.hitUrl, styles.urlRowText, { color: theme.signalText }]}
          >
            {info.url}
          </Text>
        </Pressable>
      ) : null}
      {metaParts.length > 0 ? (
        <Text style={[styles.metaHint, { color: theme.tertiaryForeground }]}>
          {metaParts.join(" · ")}
        </Text>
      ) : null}
      {excerptPreview ? (
        <View
          style={[
            styles.excerptBox,
            { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
          ]}
        >
          <Text selectable style={[styles.excerptText, { color: theme.mutedForeground }]}>
            {excerptPreview}
          </Text>
        </View>
      ) : null}
    </View>
  );
}

function PythonInlinePreview({ detail, theme }: { detail: ToolDetailView; theme: AppTheme }) {
  const py = detail.python;
  if (!py || (!py.code && !py.stdout && !py.stderr)) {
    return <GenericInlinePreview detail={detail} theme={theme} />;
  }

  return (
    <View style={styles.sectionBlock}>
      {(py.exitCode !== null || py.durationMs !== null) ? (
        <View style={styles.chipRow}>
          {py.exitCode !== null ? (
            <View
              style={[
                styles.metaChip,
                {
                  backgroundColor: py.exitCode === 0 ? theme.successSurface : theme.dangerSurface,
                  borderColor: theme.border,
                },
              ]}
            >
              <Text
                style={[
                  styles.metaChipText,
                  { color: py.exitCode === 0 ? theme.success : theme.danger },
                ]}
              >
                exit {py.exitCode}
              </Text>
            </View>
          ) : null}
          {py.durationMs !== null ? (
            <View
              style={[
                styles.metaChip,
                { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
              ]}
            >
              <Text style={[styles.metaChipText, { color: theme.mutedForeground }]}>
                {py.durationMs} ms
              </Text>
            </View>
          ) : null}
        </View>
      ) : null}

      {py.code ? (
        <MonoSection
          label="Python 代码"
          text={truncateLinesPreview(py.code, 6, 360).preview}
          theme={theme}
        />
      ) : null}
      {py.stdout ? (
        <MonoSection
          label="标准输出 (stdout)"
          text={truncateLinesPreview(py.stdout, 6, 360).preview}
          theme={theme}
        />
      ) : null}
      {py.stderr ? (
        <MonoSection
          danger
          label="标准错误 (stderr)"
          text={truncateLinesPreview(py.stderr, 6, 360).preview}
          theme={theme}
        />
      ) : null}
    </View>
  );
}

function GenericInlinePreview({ detail, theme }: { detail: ToolDetailView; theme: AppTheme }) {
  const argsPreview = detail.argumentsText
    ? truncateLinesPreview(detail.argumentsText, 4, 240).preview
    : null;
  const resultPreview = detail.resultText
    ? truncateLinesPreview(detail.resultText, 6, 360).preview
    : null;

  if (!argsPreview && !resultPreview && !detail.errorText) {
    return (
      <Text style={[styles.emptyResult, { color: theme.tertiaryForeground }]}>
        暂无结果详情
      </Text>
    );
  }

  return (
    <View style={styles.sectionBlock}>
      {argsPreview ? <MonoSection label="输入参数" text={argsPreview} theme={theme} /> : null}
      {resultPreview ? <MonoSection label="输出结果" text={resultPreview} theme={theme} /> : null}
    </View>
  );
}

function MonoSection({
  label,
  text,
  danger = false,
  theme,
}: {
  label: string;
  text: string;
  danger?: boolean;
  theme: AppTheme;
}) {
  return (
    <View style={styles.monoSection}>
      <Text
        style={[
          styles.sectionLabel,
          { color: danger ? theme.danger : theme.mutedForeground },
        ]}
      >
        {label}
      </Text>
      <View
        style={[
          styles.monoBox,
          {
            backgroundColor: danger ? theme.dangerSurface : theme.codeBackground,
            borderColor: danger ? theme.danger : theme.border,
          },
        ]}
      >
        <Text
          selectable
          style={[
            styles.monoText,
            { color: danger ? theme.danger : theme.foreground },
          ]}
        >
          {text}
        </Text>
      </View>
    </View>
  );
}

function ChildSubStepRow({
  child,
  onPress,
  theme,
}: {
  child: ToolOperationRecord;
  onPress: () => void;
  theme: AppTheme;
}) {
  const title = buildToolStepTitle(child.event);
  const hasUrl = title.includes("://");
  const statusDotColor =
    child.status === "running" || child.status === "pending"
      ? theme.primary
      : child.status === "error" || child.status === "rejected" || child.status === "aborted"
        ? theme.danger
        : theme.success;

  return (
    <Pressable
      accessibilityRole="button"
      onPress={onPress}
      style={({ pressed }) => [
        styles.childRow,
        {
          backgroundColor: pressed ? theme.surfaceHover : theme.surfaceSubtle,
          borderColor: theme.border,
        },
      ]}
    >
      <View style={[styles.childDot, { backgroundColor: statusDotColor }]} />
      <Text
        ellipsizeMode={hasUrl ? "middle" : "tail"}
        numberOfLines={1}
        style={[styles.childTitle, { color: theme.foreground }]}
      >
        {title}
      </Text>
      <Text style={[styles.childStatus, { color: theme.tertiaryForeground }]}>
        {resolveStatusLabel(child.status)}
      </Text>
      <MaterialCommunityIcons color={theme.tertiaryForeground} name="chevron-right" size={16} />
    </Pressable>
  );
}

function ToolDetailModal({
  selection,
  onClose,
  onOpenChild,
  onReturnParent,
  theme,
}: {
  selection: DetailModalSelection | null;
  onClose: () => void;
  onOpenChild: (child: ToolOperationRecord) => void;
  onReturnParent: () => void;
  theme: AppTheme;
}) {
  const detail = useMemo(
    () => (selection ? extractToolDetailView(selection.record) : null),
    [selection],
  );

  if (!selection || !detail) {
    return null;
  }

  const { record, children, parentSelection } = selection;
  const title = buildToolStepTitle(record.event);
  const subtitle = `${describeToolEvent(record.event)} · ${resolveStatusLabel(record.status)}`;

  return (
    <BottomSheetModal
      headerRight={
        parentSelection ? (
          <Pressable
            accessibilityRole="button"
            hitSlop={4}
            onPress={onReturnParent}
            style={[
              styles.backParentBtn,
              { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
            ]}
          >
            <MaterialCommunityIcons color={theme.foreground} name="arrow-left" size={14} />
            <Text style={[styles.backParentText, { color: theme.foreground }]}>返回上级</Text>
          </Pressable>
        ) : undefined
      }
      onClose={onClose}
      subtitle={subtitle}
      theme={theme}
      title={title}
      visible
    >
      {detail.errorText ? <ErrorCallout errorText={detail.errorText} theme={theme} /> : null}

      <RecoveryChips detail={detail} theme={theme} />

      {detail.toolKind === "web_search" && detail.isImageSearch && detail.webSearchHits.length === 0 ? (
        <Text style={[styles.hitEmptyText, { color: theme.mutedForeground }]}>
          未找到匹配图片
        </Text>
      ) : null}

      {detail.toolKind === "web_search" && detail.webSearchHits.length > 0 ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: theme.mutedForeground }]}>
            全部搜索命中（{detail.webSearchHits.length}）
          </Text>
          {detail.isImageSearch ? (
            <Text style={[styles.hitNoticeText, { color: theme.mutedForeground }]}>
              部分图片为临时外链（有效期 7 天），过期后可直接访问来源页。
            </Text>
          ) : null}
          <View style={styles.hitsList}>
            {detail.webSearchHits.map((hit, idx) => (
              <SearchHitCard
                key={`${hit.url || hit.title}-${idx}`}
                hit={hit}
                isImageSearch={detail.isImageSearch}
                showFullSnippet
                theme={theme}
              />
            ))}
          </View>
        </View>
      ) : null}

      {detail.toolKind === "read_url" && detail.readUrl ? (
        <View style={styles.sectionBlock}>
          {detail.readUrl.url ? (
            <Pressable
              accessibilityRole={isSafeExternalUrl(detail.readUrl.url) ? "link" : undefined}
              disabled={!isSafeExternalUrl(detail.readUrl.url)}
              onPress={() => {
                if (detail.readUrl?.url && isSafeExternalUrl(detail.readUrl.url)) {
                  Linking.openURL(detail.readUrl.url).catch(() => {});
                }
              }}
              style={[
                styles.modalUrlBox,
                { backgroundColor: theme.surfaceSubtle, borderColor: theme.border },
              ]}
            >
              <MaterialCommunityIcons color={theme.signalText} name="open-in-new" size={15} />
              <Text
                ellipsizeMode="middle"
                numberOfLines={1}
                style={[styles.hitUrl, styles.urlRowText, { color: theme.signalText }]}
              >
                {detail.readUrl.url}
              </Text>
            </Pressable>
          ) : null}
          {detail.readUrl.excerpt ? (
            <MonoSection label="网页正文摘录" text={detail.readUrl.excerpt} theme={theme} />
          ) : null}
        </View>
      ) : null}

      {detail.toolKind === "python_runner" && detail.python ? (
        <View style={styles.sectionBlock}>
          {detail.python.code ? (
            <MonoSection label="Python 代码" text={detail.python.code} theme={theme} />
          ) : null}
          {detail.python.input ? (
            <MonoSection label="标准输入 (stdin)" text={detail.python.input} theme={theme} />
          ) : null}
          {detail.python.stdout ? (
            <MonoSection label="标准输出 (stdout)" text={detail.python.stdout} theme={theme} />
          ) : null}
          {detail.python.stderr ? (
            <MonoSection danger label="标准错误 (stderr)" text={detail.python.stderr} theme={theme} />
          ) : null}
        </View>
      ) : null}

      {detail.argumentsText ? (
        <MonoSection label="原始输入参数" text={detail.argumentsText} theme={theme} />
      ) : null}

      {detail.resultText && detail.toolKind !== "python_runner" ? (
        <MonoSection label="完整结果输出" text={detail.resultText} theme={theme} />
      ) : null}

      {children.length > 0 ? (
        <View style={styles.sectionBlock}>
          <Text style={[styles.sectionLabel, { color: theme.mutedForeground }]}>
            关联子步骤（{children.length}）
          </Text>
          <View style={styles.childrenList}>
            {children.map((child) => (
              <ChildSubStepRow
                key={child.id}
                child={child}
                onPress={() => onOpenChild(child)}
                theme={theme}
              />
            ))}
          </View>
        </View>
      ) : null}
    </BottomSheetModal>
  );
}

function resolveSummaryToneColor(tone: CotSummaryTone, theme: AppTheme): string {
  if (tone === "active") return theme.primary;
  if (tone === "danger") return theme.danger;
  if (tone === "warning") return theme.warning;
  if (tone === "success") return theme.success;
  return theme.mutedForeground;
}

function resolveSummaryToneIcon(
  tone: CotSummaryTone,
): keyof typeof MaterialCommunityIcons.glyphMap {
  if (tone === "danger") return "alert-circle-outline";
  if (tone === "warning") return "alert-outline";
  if (tone === "success") return "check-circle-outline";
  return "star-four-points";
}

function resolveStepDotColor(step: CotTimelineStep, theme: AppTheme): string {
  if (step.kind === "reasoning") return theme.warning;
  const status = step.kind === "toolGroup" ? step.status : step.record.status;
  if (status === "running" || status === "pending") return theme.primary;
  if (status === "error" || status === "rejected" || status === "aborted") return theme.danger;
  return theme.success;
}

function resolveStatusLabel(status: ToolCallStatus): string {
  if (status === "running") return "执行中";
  if (status === "pending") return "待审批";
  if (status === "error") return "失败";
  if (status === "rejected") return "已拒绝";
  if (status === "aborted") return "已中止";
  return "完成";
}

function resolveIconName(
  iconKey: ToolDisplayIconKey,
): keyof typeof MaterialCommunityIcons.glyphMap {
  switch (iconKey) {
    case "globe":
      return "web";
    case "search":
      return "magnify";
    case "file":
      return "file-document-outline";
    case "code":
      return "code-braces";
    case "clock":
      return "clock-outline";
    case "book":
      return "book-open-outline";
    case "lightbulb":
      return "lightbulb-on-outline";
    default:
      return "wrench-outline";
  }
}

function resolveStatusStyle(status: ToolCallStatus, theme: AppTheme) {
  if (status === "success") return { backgroundColor: theme.successSurface };
  if (status === "running" || status === "pending") return { backgroundColor: theme.primarySurface };
  if (status === "error") return { backgroundColor: theme.dangerSurface };
  if (status === "rejected" || status === "aborted") return { backgroundColor: theme.warningSurface };
  return { backgroundColor: theme.surfaceSubtle };
}

function resolveStatusTextStyle(status: ToolCallStatus, theme: AppTheme) {
  if (status === "success") return { color: theme.success };
  if (status === "error") return { color: theme.danger };
  if (status === "rejected" || status === "aborted") return { color: theme.warning };
  if (status === "running" || status === "pending") return { color: theme.signalText };
  return { color: theme.mutedForeground };
}

const styles = StyleSheet.create({
  root: {
    rowGap: spacing.sm,
  },
  summaryBar: {
    alignItems: "center",
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    flexDirection: "row",
    minHeight: 44,
    paddingHorizontal: spacing.md,
    paddingVertical: 8,
    columnGap: spacing.sm,
  },
  summaryBarMainPress: {
    alignItems: "center",
    columnGap: spacing.sm,
    flex: 1,
    flexDirection: "row",
    minWidth: 0,
  },
  summaryLeading: {
    alignItems: "center",
    height: 18,
    justifyContent: "center",
    width: 18,
  },
  summaryTextCol: {
    flex: 1,
    minWidth: 0,
    rowGap: 1,
  },
  summaryHeadline: {
    fontSize: 13,
    fontWeight: "600",
    lineHeight: 18,
  },
  summarySubline: {
    fontSize: 11,
    lineHeight: 15,
  },
  summaryTrailing: {
    alignItems: "center",
    columnGap: 6,
    flexDirection: "row",
    flexShrink: 0,
  },
  stopToolsPill: {
    alignItems: "center",
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 4,
    flexDirection: "row",
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  stopToolsText: {
    fontSize: 11,
    fontWeight: "700",
  },
  summaryChevronBtn: {
    alignItems: "center",
    columnGap: 2,
    flexDirection: "row",
    justifyContent: "center",
    paddingVertical: 2,
  },
  summaryActionText: {
    fontSize: 12,
    fontWeight: "600",
  },
  outlineBox: {
    borderRadius: radii.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    rowGap: spacing.sm,
  },
  outlineHeader: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
    columnGap: spacing.sm,
  },
  outlineHeaderLeft: {
    alignItems: "center",
    columnGap: 6,
    flex: 1,
    flexDirection: "row",
    flexWrap: "wrap",
    minWidth: 0,
  },
  outlineTitle: {
    fontSize: 12,
    fontWeight: "700",
  },
  loadingDetailBadge: {
    alignItems: "center",
    columnGap: 4,
    flexDirection: "row",
  },
  loadingDetailText: {
    fontSize: 11,
  },
  masterButton: {
    alignItems: "center",
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 3,
    flexDirection: "row",
    flexShrink: 0,
    minHeight: 32,
    paddingHorizontal: 10,
    paddingVertical: 4,
  },
  masterButtonText: {
    fontSize: 11,
    fontWeight: "600",
  },
  timelineList: {
    rowGap: 0,
  },
  nodeRow: {
    alignItems: "stretch",
    columnGap: spacing.sm,
    flexDirection: "row",
  },
  railColumn: {
    alignItems: "center",
    width: 14,
  },
  railTop: {
    height: 15,
    width: 1,
  },
  nodeDot: {
    borderRadius: 4,
    borderWidth: 2,
    height: 8,
    width: 8,
  },
  railBottom: {
    flex: 1,
    width: 1,
  },
  nodeCardCol: {
    flex: 1,
    minWidth: 0,
  },
  nodeCardSpacing: {
    paddingBottom: spacing.sm,
  },
  card: {
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  cardHeaderPress: {
    flexDirection: "column",
    // 手机可点行统一 ≥44px（ADR-0045）。
    minHeight: 44,
    paddingHorizontal: spacing.md,
    paddingVertical: 9,
    rowGap: 4,
  },
  titleRow: {
    alignItems: "center",
    columnGap: spacing.sm,
    flexDirection: "row",
  },
  titleWrap: {
    flex: 1,
    minWidth: 0,
  },
  titleMeta: {
    alignItems: "center",
    columnGap: 6,
    flexDirection: "row",
    flexShrink: 0,
  },
  cardTitle: {
    fontSize: 13,
    fontWeight: "700",
    lineHeight: 19,
  },
  summaryText: {
    fontSize: 12,
    lineHeight: 17,
    paddingLeft: 24,
  },
  reasoningText: {
    borderTopWidth: StyleSheet.hairlineWidth,
    fontSize: 13,
    lineHeight: 20,
    padding: spacing.md,
  },
  countBadge: {
    borderRadius: radii.pill,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  countBadgeText: {
    fontSize: 10,
    fontWeight: "600",
  },
  statusBadge: {
    borderRadius: radii.pill,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  statusText: {
    fontSize: 10,
    fontWeight: "700",
  },
  cardBody: {
    borderTopWidth: StyleSheet.hairlineWidth,
    padding: spacing.md,
    rowGap: spacing.sm,
  },
  groupSubCard: {
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
  },
  groupSubHeaderPress: {
    flexDirection: "column",
    minHeight: 44,
    paddingHorizontal: spacing.sm,
    paddingVertical: 8,
    rowGap: 3,
  },
  groupSubTitle: {
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 17,
  },
  previewWrap: {
    rowGap: spacing.sm,
  },
  errorBox: {
    alignItems: "flex-start",
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 8,
    flexDirection: "row",
    padding: spacing.sm,
  },
  errorText: {
    flex: 1,
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 18,
  },
  chipRow: {
    flexDirection: "row",
    flexWrap: "wrap",
    gap: 6,
  },
  metaChip: {
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: 8,
    paddingVertical: 2,
  },
  metaChipText: {
    fontSize: 11,
    fontWeight: "600",
  },
  sectionBlock: {
    rowGap: 6,
  },
  sectionLabel: {
    fontSize: 11,
    fontWeight: "700",
  },
  hitsList: {
    rowGap: 6,
  },
  hitCard: {
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    minHeight: 44,
    padding: spacing.sm,
    rowGap: 3,
  },
  hitThumb: {
    width: "100%",
    aspectRatio: 4 / 3,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: 6,
  },
  hitThumbFallback: {
    width: "100%",
    aspectRatio: 4 / 3,
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    borderStyle: "dashed",
    alignItems: "center",
    justifyContent: "center",
    rowGap: 4,
    padding: spacing.xs,
    marginBottom: 6,
  },
  hitThumbFallbackText: {
    fontSize: 11,
    lineHeight: 15,
    textAlign: "center",
  },
  hitNoticeText: {
    fontSize: 11,
    lineHeight: 15,
    marginBottom: 4,
  },
  hitEmptyText: {
    fontSize: 12,
    lineHeight: 17,
    paddingVertical: spacing.sm,
  },
  hitTitleRow: {
    alignItems: "flex-start",
    columnGap: 6,
    flexDirection: "row",
    justifyContent: "space-between",
  },
  hitTitle: {
    flex: 1,
    fontSize: 12,
    fontWeight: "600",
    lineHeight: 17,
  },
  hitUrl: {
    fontSize: 11,
    lineHeight: 15,
  },
  hitSnippet: {
    fontSize: 11,
    lineHeight: 16,
  },
  readTitle: {
    fontSize: 13,
    fontWeight: "700",
    lineHeight: 18,
  },
  urlRow: {
    alignItems: "center",
    columnGap: 6,
    flexDirection: "row",
    minHeight: 44,
  },
  urlRowText: {
    flex: 1,
    minWidth: 0,
  },
  metaHint: {
    fontSize: 11,
  },
  excerptBox: {
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.sm,
  },
  excerptText: {
    fontSize: 12,
    lineHeight: 18,
  },
  monoSection: {
    rowGap: 4,
  },
  monoBox: {
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    padding: spacing.sm,
  },
  monoText: {
    fontFamily: MONO_FONT,
    fontSize: 11,
    lineHeight: 16,
  },
  emptyResult: {
    fontSize: 12,
    lineHeight: 18,
  },
  emptyProcessText: {
    fontSize: 12,
    lineHeight: 18,
  },
  childrenBox: {
    rowGap: 6,
  },
  childrenList: {
    rowGap: 4,
  },
  childRow: {
    alignItems: "center",
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 8,
    flexDirection: "row",
    minHeight: 44,
    paddingHorizontal: spacing.sm,
    paddingVertical: 6,
  },
  childDot: {
    borderRadius: 3,
    height: 6,
    width: 6,
  },
  childTitle: {
    flex: 1,
    fontSize: 12,
    fontWeight: "500",
    minWidth: 0,
  },
  childStatus: {
    fontSize: 11,
    fontWeight: "600",
  },
  moreHint: {
    fontSize: 11,
  },
  detailButton: {
    alignItems: "center",
    alignSelf: "flex-start",
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 5,
    flexDirection: "row",
    minHeight: 40,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  detailButtonText: {
    fontSize: 12,
    fontWeight: "600",
  },
  backParentBtn: {
    alignItems: "center",
    borderRadius: radii.pill,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 4,
    flexDirection: "row",
    minHeight: 32,
    paddingHorizontal: 10,
    paddingVertical: 5,
  },
  backParentText: {
    fontSize: 12,
    fontWeight: "600",
  },
  modalUrlBox: {
    alignItems: "center",
    borderRadius: radii.sm,
    borderWidth: StyleSheet.hairlineWidth,
    columnGap: 8,
    flexDirection: "row",
    minHeight: 44,
    padding: spacing.sm,
  },
});
