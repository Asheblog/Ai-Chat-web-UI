import { buildToolStepTitle, type ToolDisplayIconKey } from "@aichat/shared/cot-timeline";
import type { ToolCallStatus } from "@aichat/shared/chat-stream-contract";
import { describeToolEvent, type ToolEvent } from "@aichat/shared/tool-events";
import type { ToolOperationRecord } from "@aichat/shared/tool-operations";
import {
  AlertCircle,
  AlertTriangle,
  ArrowLeft,
  BookOpen,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  ChevronUp,
  Clock,
  Code2,
  Copy,
  ExternalLink,
  FileText,
  Globe,
  ImageOff,
  Lightbulb,
  Link2,
  Loader2,
  Maximize2,
  Search,
  Sparkles,
  StopCircle,
  Wrench,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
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
} from "../domain/cot-timeline-model";
import { Badge, Modal } from "./common/Primitives";
import { copyTextToClipboard, openExternalUrl } from "./common/native-helpers";

export type CotTimelineProps = {
  reasoningRaw: string;
  toolEvents: ToolEvent[];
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

export function CotTimeline({
  reasoningRaw,
  toolEvents,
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

  const canRequestDetail = viewModel.hasContent && onRequestDetail != null;
  const requestDetailRef = useRef(onRequestDetail);
  useEffect(() => {
    requestDetailRef.current = onRequestDetail;
  }, [onRequestDetail]);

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

  const openDetailModal = (record: ToolOperationRecord) => {
    setDetailSelection((current) => ({
      record,
      children: collectRecordDescendants(record.id, viewModel.index),
      parentSelection: current ?? undefined,
    }));
  };

  const { summaryView } = viewModel;

  return (
    <div className="cot-root">
      <div className="cot-summary-bar" data-open={isOpen ? "true" : "false"}>
        <button
          aria-expanded={isOpen}
          aria-label={summaryView.ariaLabel}
          className="cot-summary-main"
          onClick={handleToggleBar}
          type="button"
        >
          <span style={{ display: "inline-flex", flexShrink: 0 }}>
            {summaryView.tone === "active" ? (
              <Loader2 className="spin" color="var(--primary)" size={15} />
            ) : (
              renderSummaryToneIcon(summaryView.tone)
            )}
          </span>
          <div className="cot-summary-text">
            <div className="cot-summary-headline">{summaryView.headline}</div>
            {summaryView.subline ? (
              <div className="cot-summary-subline">{summaryView.subline}</div>
            ) : null}
          </div>
        </button>

        <div className="cot-summary-trailing">
          {canStopTools && onStopTools ? (
            <button
              aria-label="停止继续调用工具"
              className="cot-stop-tools-btn"
              onClick={onStopTools}
              type="button"
            >
              <StopCircle size={13} />
              <span>停止工具</span>
            </button>
          ) : null}

          <button
            aria-label={isOpen ? "收起过程" : "展开过程"}
            className="cot-chevron-btn"
            onClick={handleToggleBar}
            type="button"
          >
            <span>{isOpen ? "收起" : "过程"}</span>
            {isOpen ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </button>
        </div>
      </div>

      {isOpen ? (
        <div className="cot-outline-box">
          <div className="cot-outline-header">
            <div className="cot-outline-title">
              <Sparkles size={13} />
              <span className="num-mono">过程步骤 · {summaryView.stepCount} 步</span>
              {isLoadingDetail ? (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--tertiary-fg)", fontWeight: 500 }}>
                  <Loader2 className="spin" size={12} />
                  <span>同步详情…</span>
                </span>
              ) : null}
            </div>

            {viewModel.expandableKeys.length > 0 ? (
              <button
                aria-pressed={allExpanded}
                className="cot-master-btn"
                onClick={handleToggleAll}
                type="button"
              >
                {allExpanded ? <ChevronUp size={13} /> : <ChevronDown size={13} />}
                <span>{allExpanded ? "全部收起" : "全部展开"}</span>
              </button>
            ) : null}
          </div>

          {viewModel.steps.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--tertiary-fg)" }}>
              本轮只记录了思考耗时，没有可展开的过程步骤。
            </div>
          ) : null}

          <div className="cot-timeline-list">
            {viewModel.steps.map((step, index) => {
              const isFirst = index === 0;
              const isLast = index === viewModel.steps.length - 1;
              const dotColor = resolveStepDotColor(step);
              const expanded = resolveItemExpanded(
                expandState,
                step.key,
                viewModel.autoExpandKeys.has(step.key),
                defaultExpanded,
                step.kind === "reasoning",
              );

              return (
                <div key={step.key} className="cot-node-row">
                  <div className="cot-rail-col">
                    <div className={`cot-rail-top ${isFirst ? "cot-rail-top--hidden" : ""}`} />
                    <div className="cot-node-dot" style={{ background: dotColor }} />
                    <div className={`cot-rail-bottom ${isLast ? "cot-rail-bottom--hidden" : ""}`} />
                  </div>

                  <div className="cot-node-card-col">
                    {step.kind === "reasoning" ? (
                      <CotReasoningCard
                        expanded={expanded}
                        isStreamingTail={isStreaming && step.key === viewModel.lastReasoningKey}
                        onToggle={() => handleToggleStep(step.key)}
                        step={step}
                      />
                    ) : step.kind === "toolGroup" ? (
                      <CotToolGroupCard
                        expanded={expanded}
                        onOpenDetail={openDetailModal}
                        onToggle={() => handleToggleStep(step.key)}
                        step={step}
                      />
                    ) : (
                      <CotToolCard
                        expanded={expanded}
                        onOpenDetail={openDetailModal}
                        onToggle={() => handleToggleStep(step.key)}
                        step={step}
                      />
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      ) : null}

      <ToolDetailModal
        onClose={() => setDetailSelection(null)}
        onOpenChild={openDetailModal}
        onReturnParent={() =>
          setDetailSelection((current) => current?.parentSelection ?? null)
        }
        selection={detailSelection}
      />
    </div>
  );
}

function CotReasoningCard({
  step,
  expanded,
  isStreamingTail,
  onToggle,
}: {
  step: CotReasoningStep;
  expanded: boolean;
  isStreamingTail: boolean;
  onToggle: () => void;
}) {
  return (
    <div className="cot-step-card">
      <button aria-expanded={expanded} className="cot-step-header" onClick={onToggle} type="button">
        <div className="cot-step-title-row">
          <Lightbulb color="var(--warning)" size={15} style={{ flexShrink: 0 }} />
          <span className="cot-step-title">{step.title}</span>
          <div className="cot-step-meta">
            <Badge label="深度思考" tone="warning" />
            {isStreamingTail ? <Loader2 className="spin" color="var(--primary)" size={13} /> : null}
            {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </div>
        </div>
      </button>
      {expanded ? <p className="cot-reasoning-body">{step.text}</p> : null}
    </div>
  );
}

function CotToolCard({
  step,
  expanded,
  onToggle,
  onOpenDetail,
}: {
  step: CotToolStep;
  expanded: boolean;
  onToggle: () => void;
  onOpenDetail: (record: ToolOperationRecord) => void;
}) {
  const { record, children, title, iconKey, summaryText } = step;
  const status = record.status;

  return (
    <div className="cot-step-card">
      <button aria-expanded={expanded} className="cot-step-header" onClick={onToggle} type="button">
        <div className="cot-step-title-row">
          <span style={{ display: "inline-flex", flexShrink: 0 }}>
            {renderToolIcon(iconKey, status === "error" ? "var(--danger)" : "var(--primary)")}
          </span>
          <span className="cot-step-title" title={title}>
            {title}
          </span>
          <div className="cot-step-meta">
            {children.length > 0 ? <Badge label={`${children.length} 子步`} /> : null}
            <Badge label={resolveStatusLabel(status)} tone={resolveStatusTone(status)} />
            {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </div>
        </div>
        {summaryText && !expanded ? <div className="cot-step-summary">{summaryText}</div> : null}
      </button>

      {expanded ? (
        <div className="cot-step-body">
          <ToolInlinePreview
            childrenRecords={children}
            onOpenChildDetail={onOpenDetail}
            onOpenDetail={() => onOpenDetail(record)}
            record={record}
          />
        </div>
      ) : null}
    </div>
  );
}

function CotToolGroupCard({
  step,
  expanded,
  onToggle,
  onOpenDetail,
}: {
  step: CotToolGroupStep;
  expanded: boolean;
  onToggle: () => void;
  onOpenDetail: (record: ToolOperationRecord) => void;
}) {
  return (
    <div className="cot-step-card">
      <button aria-expanded={expanded} className="cot-step-header" onClick={onToggle} type="button">
        <div className="cot-step-title-row">
          <span style={{ display: "inline-flex", flexShrink: 0 }}>
            {renderToolIcon(step.iconKey, step.status === "error" ? "var(--danger)" : "var(--primary)")}
          </span>
          <span className="cot-step-title">{step.label}</span>
          <div className="cot-step-meta">
            <Badge label={`${step.items.length} 次调用`} />
            <Badge label={resolveStatusLabel(step.status)} tone={resolveStatusTone(step.status)} />
            {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
          </div>
        </div>
        {step.summaryText && !expanded ? (
          <div className="cot-step-summary">{step.summaryText}</div>
        ) : null}
      </button>

      {expanded ? (
        <div className="cot-step-body">
          {step.items.map((item) => (
            <CotGroupItemRow key={item.record.id} item={item} onOpenDetail={onOpenDetail} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

function CotGroupItemRow({
  item,
  onOpenDetail,
}: {
  item: CotToolStep;
  onOpenDetail: (record: ToolOperationRecord) => void;
}) {
  const [expanded, setExpanded] = useState(false);
  const { record, children, title, iconKey, summaryText } = item;

  return (
    <div className="cot-step-card" style={{ background: "var(--surface-subtle)" }}>
      <button
        aria-expanded={expanded}
        className="cot-step-header"
        onClick={() => setExpanded((prev) => !prev)}
        type="button"
      >
        <div className="cot-step-title-row">
          <span style={{ display: "inline-flex", flexShrink: 0 }}>
            {renderToolIcon(iconKey, record.status === "error" ? "var(--danger)" : "var(--primary)", 14)}
          </span>
          <span className="cot-step-title" style={{ fontSize: 12 }} title={title}>
            {title}
          </span>
          <div className="cot-step-meta">
            <Badge label={resolveStatusLabel(record.status)} tone={resolveStatusTone(record.status)} />
            {expanded ? <ChevronUp size={14} /> : <ChevronDown size={14} />}
          </div>
        </div>
        {summaryText && !expanded ? <div className="cot-step-summary">{summaryText}</div> : null}
      </button>

      {expanded ? (
        <div className="cot-step-body">
          <ToolInlinePreview
            childrenRecords={children}
            onOpenChildDetail={onOpenDetail}
            onOpenDetail={() => onOpenDetail(record)}
            record={record}
          />
        </div>
      ) : null}
    </div>
  );
}

function ToolInlinePreview({
  record,
  childrenRecords,
  onOpenDetail,
  onOpenChildDetail,
}: {
  record: ToolOperationRecord;
  childrenRecords: ToolOperationRecord[];
  onOpenDetail: () => void;
  onOpenChildDetail: (child: ToolOperationRecord) => void;
}) {
  const detail = useMemo(() => extractToolDetailView(record), [record]);
  const shownChildren = childrenRecords.slice(0, INLINE_CHILDREN_LIMIT);
  const hasMoreChildren = childrenRecords.length > INLINE_CHILDREN_LIMIT;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {detail.errorText ? (
        <div className="notice-banner notice-banner--error">
          <AlertCircle size={14} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>{detail.errorText}</span>
        </div>
      ) : null}

      <RecoveryChips detail={detail} />

      {detail.toolKind === "web_search" ? (
        <WebSearchInlinePreview detail={detail} />
      ) : detail.toolKind === "read_url" ? (
        <ReadUrlInlinePreview detail={detail} />
      ) : detail.toolKind === "python_runner" ? (
        <PythonInlinePreview detail={detail} />
      ) : (
        <GenericInlinePreview detail={detail} />
      )}

      {shownChildren.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span className="field-label">子步骤（{childrenRecords.length}）</span>
          {shownChildren.map((child) => (
            <ChildSubStepRow key={child.id} child={child} onPress={() => onOpenChildDetail(child)} />
          ))}
          {hasMoreChildren ? (
            <span style={{ fontSize: 11, color: "var(--tertiary-fg)" }}>
              还有 {childrenRecords.length - INLINE_CHILDREN_LIMIT} 个子步骤，可在完整详情中查看
            </span>
          ) : null}
        </div>
      ) : null}

      <div>
        <button
          className="btn btn--secondary btn--sm"
          onClick={onOpenDetail}
          style={{ borderRadius: 999 }}
          type="button"
        >
          <Maximize2 size={13} />
          <span>查看完整详情</span>
        </button>
      </div>
    </div>
  );
}

function RecoveryChips({ detail }: { detail: ToolDetailView }) {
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
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
      {chips.map((chip) => (
        <Badge key={chip.label} label={chip.label} tone={chip.tone} />
      ))}
    </div>
  );
}

function WebSearchInlinePreview({ detail }: { detail: ToolDetailView }) {
  if (detail.isImageSearchEmpty) {
    return <div className="cot-hit-empty">未找到匹配图片</div>;
  }
  if (detail.webSearchHits.length === 0) {
    return <GenericInlinePreview detail={detail} />;
  }
  const hits = detail.webSearchHits.slice(0, INLINE_HITS_LIMIT);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <span className="field-label">{`搜索结果（共 ${detail.webSearchHits.length} 条）`}</span>
      {detail.isImageSearch ? (
        <p className="cot-hit-notice">部分图片为临时外链（有效期 7 天），过期后可直接访问来源页。</p>
      ) : null}
      <div className={detail.isImageSearch ? "cot-hit-grid" : undefined} style={detail.isImageSearch ? undefined : { display: "flex", flexDirection: "column", gap: 6 }}>
        {hits.map((hit, idx) => (
          <SearchHitCard
            key={`${hit.url || hit.title}-${idx}`}
            hit={hit}
            isImageSearch={detail.isImageSearch}
            showFullSnippet={false}
          />
        ))}
      </div>
    </div>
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
}: {
  candidates: string[];
  alt: string;
}) {
  const [candidateIndex, setCandidateIndex] = useState(0);
  const [failed, setFailed] = useState(false);
  const activeSrc = candidates[candidateIndex];
  if (failed || !activeSrc) {
    return (
      <div
        role="img"
        aria-label={`预览已过期或无法加载：${alt}`}
        className="cot-hit-thumb-fallback"
      >
        <ImageOff size={16} />
        <span>预览已过期或无法加载</span>
      </div>
    );
  }
  // Search hits are public: use the CSP-approved media protocol without a profile or its credentials.
  return (
    <img
      src={`aichat-media://search-image?url=${encodeURIComponent(activeSrc)}`}
      alt={alt}
      loading="lazy"
      referrerPolicy="no-referrer"
      className="cot-hit-thumb"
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
}: {
  hit: NormalizedSearchHit;
  isImageSearch?: boolean;
  showFullSnippet: boolean;
}) {
  const canOpen = isSafeExternalUrl(hit.url);
  const candidates = isImageSearch ? collectHitImageCandidates(hit) : [];
  return (
    <button
      className={isImageSearch ? "cot-hit-card cot-hit-card--image" : "cot-hit-card"}
      disabled={!canOpen}
      onClick={() => {
        if (canOpen) void openExternalUrl(hit.url);
      }}
      type="button"
    >
      {isImageSearch ? (
        <HitThumbnail
          key={candidates.join("|")}
          candidates={candidates}
          alt={hit.imageAlt || hit.title || "搜索结果图片"}
        />
      ) : null}
      <div className="cot-hit-title">
        <span>{hit.title}</span>
        {canOpen ? <ExternalLink color="var(--signal-text)" size={13} /> : null}
      </div>
      {hit.url ? (
        <div className="cot-hit-url">{hit.host ? `${hit.host} · ${hit.url}` : hit.url}</div>
      ) : null}
      {hit.snippet ? (
        <div
          className="cot-hit-snippet"
          style={
            showFullSnippet
              ? undefined
              : {
                  display: "-webkit-box",
                  WebkitLineClamp: 2,
                  WebkitBoxOrient: "vertical",
                  overflow: "hidden",
                }
          }
        >
          {hit.snippet}
        </div>
      ) : null}
    </button>
  );
}

function ReadUrlInlinePreview({ detail }: { detail: ToolDetailView }) {
  const info = detail.readUrl;
  if (!info || (!info.title && !info.url && !info.excerpt)) {
    return <GenericInlinePreview detail={detail} />;
  }
  const canOpen = isSafeExternalUrl(info.url);
  const excerptPreview = info.excerpt ? truncateLinesPreview(info.excerpt, 5, 320).preview : null;
  const metaParts: string[] = [];
  if (info.siteName) metaParts.push(info.siteName);
  if (info.wordCount !== null) metaParts.push(`${info.wordCount} 字`);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      {info.title ? (
        <div style={{ fontSize: 13, fontWeight: 700, color: "var(--fg)" }}>{info.title}</div>
      ) : null}
      {info.url ? (
        <button
          className="msg-action-link"
          disabled={!canOpen}
          onClick={() => {
            if (canOpen && info.url) void openExternalUrl(info.url);
          }}
          style={{ justifyContent: "flex-start", padding: "2px 0", color: "var(--signal-text)" }}
          type="button"
        >
          <Link2 size={13} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {info.url}
          </span>
        </button>
      ) : null}
      {metaParts.length > 0 ? (
        <div style={{ fontSize: 11, color: "var(--tertiary-fg)" }}>{metaParts.join(" · ")}</div>
      ) : null}
      {excerptPreview ? <pre className="cot-mono-box">{excerptPreview}</pre> : null}
    </div>
  );
}

function PythonInlinePreview({ detail }: { detail: ToolDetailView }) {
  const py = detail.python;
  if (!py || (!py.code && !py.stdout && !py.stderr)) {
    return <GenericInlinePreview detail={detail} />;
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {py.exitCode !== null || py.durationMs !== null ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {py.exitCode !== null ? (
            <Badge
              label={`exit ${py.exitCode}`}
              tone={py.exitCode === 0 ? "success" : "danger"}
            />
          ) : null}
          {py.durationMs !== null ? <Badge label={`${py.durationMs} ms`} /> : null}
        </div>
      ) : null}
      {py.code ? (
        <MonoSection label="Python 代码" text={truncateLinesPreview(py.code, 6, 360).preview} />
      ) : null}
      {py.stdout ? (
        <MonoSection label="标准输出 (stdout)" text={truncateLinesPreview(py.stdout, 6, 360).preview} />
      ) : null}
      {py.stderr ? (
        <MonoSection
          danger
          label="标准错误 (stderr)"
          text={truncateLinesPreview(py.stderr, 6, 360).preview}
        />
      ) : null}
    </div>
  );
}

function GenericInlinePreview({ detail }: { detail: ToolDetailView }) {
  const argsPreview = detail.argumentsText
    ? truncateLinesPreview(detail.argumentsText, 4, 240).preview
    : null;
  const resultPreview = detail.resultText
    ? truncateLinesPreview(detail.resultText, 6, 360).preview
    : null;

  if (!argsPreview && !resultPreview && !detail.errorText) {
    return <div style={{ fontSize: 12, color: "var(--tertiary-fg)" }}>暂无结果详情</div>;
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {argsPreview ? <MonoSection label="输入参数" text={argsPreview} /> : null}
      {resultPreview ? <MonoSection label="输出结果" text={resultPreview} /> : null}
    </div>
  );
}

function MonoSection({
  label,
  text,
  danger = false,
  copyable = false,
}: {
  label: string;
  text: string;
  danger?: boolean;
  copyable?: boolean;
}) {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1500);
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
        <span className="field-label" style={danger ? { color: "var(--danger)" } : undefined}>
          {label}
        </span>
        {copyable ? (
          <button className="md-code-copy" onClick={() => void handleCopy()} type="button">
            {copied ? <Check size={11} /> : <Copy size={11} />}
            <span>{copied ? "已复制" : "复制"}</span>
          </button>
        ) : null}
      </div>
      <pre className={`cot-mono-box ${danger ? "cot-mono-box--danger" : ""}`}>{text}</pre>
    </div>
  );
}

function ChildSubStepRow({
  child,
  onPress,
}: {
  child: ToolOperationRecord;
  onPress: () => void;
}) {
  const title = buildToolStepTitle(child.event);
  const dotColor =
    child.status === "running" || child.status === "pending"
      ? "var(--primary)"
      : child.status === "error" || child.status === "rejected" || child.status === "aborted"
        ? "var(--danger)"
        : "var(--success)";

  return (
    <button
      className="cot-hit-card"
      onClick={onPress}
      style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
      type="button"
    >
      <span
        style={{
          width: 6,
          height: 6,
          borderRadius: "50%",
          background: dotColor,
          flexShrink: 0,
        }}
      />
      <span
        style={{
          flex: 1,
          minWidth: 0,
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
          fontSize: 12,
          fontWeight: 500,
          color: "var(--fg)",
        }}
      >
        {title}
      </span>
      <span style={{ fontSize: 11, color: "var(--tertiary-fg)", flexShrink: 0 }}>
        {resolveStatusLabel(child.status)}
      </span>
      <ChevronRight color="var(--tertiary-fg)" size={14} />
    </button>
  );
}

function ToolDetailModal({
  selection,
  onClose,
  onOpenChild,
  onReturnParent,
}: {
  selection: DetailModalSelection | null;
  onClose: () => void;
  onOpenChild: (child: ToolOperationRecord) => void;
  onReturnParent: () => void;
}) {
  const detail = useMemo(
    () => (selection ? extractToolDetailView(selection.record) : null),
    [selection],
  );

  if (!selection || !detail) return null;

  const { record, children, parentSelection } = selection;
  const title = buildToolStepTitle(record.event);
  const subtitle = `${describeToolEvent(record.event)} · ${resolveStatusLabel(record.status)}`;

  return (
    <Modal
      headerRight={
        parentSelection ? (
          <button
            className="btn btn--secondary btn--sm"
            onClick={onReturnParent}
            type="button"
          >
            <ArrowLeft size={13} />
            <span>返回上级</span>
          </button>
        ) : undefined
      }
      onClose={onClose}
      size="lg"
      subtitle={subtitle}
      title={title}
      visible
    >
      {detail.errorText ? (
        <div className="notice-banner notice-banner--error">
          <AlertCircle size={15} style={{ flexShrink: 0, marginTop: 2 }} />
          <span>{detail.errorText}</span>
        </div>
      ) : null}

      <RecoveryChips detail={detail} />

      {detail.isImageSearchEmpty ? (
        <div className="cot-hit-empty">未找到匹配图片</div>
      ) : null}
      {detail.toolKind === "web_search" && detail.webSearchHits.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span className="field-label">全部搜索命中（{detail.webSearchHits.length}）</span>
          {detail.isImageSearch ? (
            <p className="cot-hit-notice">部分图片为临时外链（有效期 7 天），过期后可直接访问来源页。</p>
          ) : null}
          <div className={detail.isImageSearch ? "cot-hit-grid" : undefined} style={detail.isImageSearch ? undefined : { display: "flex", flexDirection: "column", gap: 6 }}>
            {detail.webSearchHits.map((hit, idx) => (
              <SearchHitCard
                key={`${hit.url || hit.title}-${idx}`}
                hit={hit}
                isImageSearch={detail.isImageSearch}
                showFullSnippet
              />
            ))}
          </div>
        </div>
      ) : null}

      {detail.toolKind === "read_url" && detail.readUrl ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {detail.readUrl.url ? (
            <button
              className="cot-hit-card"
              disabled={!isSafeExternalUrl(detail.readUrl.url)}
              onClick={() => {
                if (detail.readUrl?.url && isSafeExternalUrl(detail.readUrl.url)) {
                  void openExternalUrl(detail.readUrl.url);
                }
              }}
              style={{ flexDirection: "row", alignItems: "center", gap: 8 }}
              type="button"
            >
              <ExternalLink color="var(--signal-text)" size={14} />
              <span className="cot-hit-url">{detail.readUrl.url}</span>
            </button>
          ) : null}
          {detail.readUrl.excerpt ? (
            <MonoSection copyable label="网页正文摘录" text={detail.readUrl.excerpt} />
          ) : null}
        </div>
      ) : null}

      {detail.toolKind === "python_runner" && detail.python ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {detail.python.code ? <MonoSection copyable label="Python 代码" text={detail.python.code} /> : null}
          {detail.python.input ? <MonoSection copyable label="标准输入 (stdin)" text={detail.python.input} /> : null}
          {detail.python.stdout ? <MonoSection copyable label="标准输出 (stdout)" text={detail.python.stdout} /> : null}
          {detail.python.stderr ? (
            <MonoSection copyable danger label="标准错误 (stderr)" text={detail.python.stderr} />
          ) : null}
        </div>
      ) : null}

      {detail.argumentsText ? (
        <MonoSection copyable label="原始输入参数" text={detail.argumentsText} />
      ) : null}

      {detail.resultText && detail.toolKind !== "python_runner" ? (
        <MonoSection copyable label="完整结果输出" text={detail.resultText} />
      ) : null}

      {children.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span className="field-label">关联子步骤（{children.length}）</span>
          {children.map((child) => (
            <ChildSubStepRow key={child.id} child={child} onPress={() => onOpenChild(child)} />
          ))}
        </div>
      ) : null}
    </Modal>
  );
}

function renderSummaryToneIcon(tone: CotSummaryTone) {
  if (tone === "danger") return <AlertCircle color="var(--danger)" size={15} />;
  if (tone === "warning") return <AlertTriangle color="var(--warning)" size={15} />;
  if (tone === "success") return <CheckCircle2 color="var(--success)" size={15} />;
  return <Sparkles color="var(--muted-fg)" size={15} />;
}

function resolveStepDotColor(step: CotTimelineStep): string {
  if (step.kind === "reasoning") return "var(--warning)";
  const status = step.kind === "toolGroup" ? step.status : step.record.status;
  if (status === "running" || status === "pending") return "var(--primary)";
  if (status === "error" || status === "rejected" || status === "aborted") return "var(--danger)";
  return "var(--success)";
}

function resolveStatusLabel(status: ToolCallStatus): string {
  if (status === "running") return "执行中";
  if (status === "pending") return "待审批";
  if (status === "error") return "失败";
  if (status === "rejected") return "已拒绝";
  if (status === "aborted") return "已中止";
  return "完成";
}

function resolveStatusTone(
  status: ToolCallStatus,
): "neutral" | "signal" | "success" | "warning" | "danger" {
  if (status === "success") return "success";
  if (status === "running" || status === "pending") return "signal";
  if (status === "error") return "danger";
  if (status === "rejected" || status === "aborted") return "warning";
  return "neutral";
}

function renderToolIcon(iconKey: ToolDisplayIconKey, color: string, size = 15) {
  switch (iconKey) {
    case "globe":
      return <Globe color={color} size={size} />;
    case "search":
      return <Search color={color} size={size} />;
    case "file":
      return <FileText color={color} size={size} />;
    case "code":
      return <Code2 color={color} size={size} />;
    case "clock":
      return <Clock color={color} size={size} />;
    case "book":
      return <BookOpen color={color} size={size} />;
    case "lightbulb":
      return <Lightbulb color={color} size={size} />;
    default:
      return <Wrench color={color} size={size} />;
  }
}
