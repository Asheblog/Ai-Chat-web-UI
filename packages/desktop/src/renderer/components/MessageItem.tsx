import {
  Archive,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  FileDown,
  Image as ImageIcon,
  Loader2,
  RefreshCw,
  Reply,
} from "lucide-react";
import { useEffect, useState } from "react";
import type { ChatMessage, ResearchPlanDecision } from "../../shared/types";
import { formatAssistantName } from "../domain/branding";
import { contentToText } from "../domain/chat-message-utils";
import { buildCompressedGroupView, formatMessageTime } from "../domain/cot-timeline-model";
import { CotTimeline } from "./CotTimeline";
import { ResearchPlanApprovalCard } from "./ResearchPlanApprovalCard";
import { RichMarkdown } from "./RichMarkdown";
import { Badge } from "./common/Primitives";
import { unwrapMediaUrl } from "./common/attachment-helpers";
import { copyTextToClipboard, saveRemoteAsset } from "./common/native-helpers";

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

function CompressedGroupCard({ message }: { message: ChatMessage }) {
  const view = buildCompressedGroupView({
    compressedMessages: message.compressedMessages,
    metadata: message.metadata,
    expanded: message.expanded,
  });
  const summary = contentToText(message.content).trim();
  const { initialExpanded } = view;
  const [expanded, setExpanded] = useState(initialExpanded);
  const groupKey = message.messageGroupId ?? message.id;

  useEffect(() => {
    setExpanded(initialExpanded);
  }, [groupKey, initialExpanded]);

  return (
    <div className="compressed-card">
      <button
        aria-expanded={expanded}
        aria-label="上下文压缩摘要"
        className="compressed-header"
        onClick={() => setExpanded((prev) => !prev)}
        type="button"
      >
        <span className="compressed-title-row">
          <Archive color="var(--signal-text)" size={15} />
          <span>上下文压缩摘要</span>
          <Badge label={view.count > 0 ? `${view.count} 条历史` : "摘要"} tone="signal" />
        </span>
        {expanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
      </button>

      {summary ? (
        <p className={`compressed-summary ${expanded ? "" : "compressed-summary--clamped"}`}>
          {summary}
        </p>
      ) : null}

      {expanded && view.items.length > 0 ? (
        <div className="compressed-history">
          {view.items.map((item) => (
            <div key={item.key} className="compressed-history-item">
              <div style={{ color: "var(--tertiary-fg)", fontSize: 11, marginBottom: 2 }}>
                {item.roleLabel}
                {item.timeLabel ? ` · ${item.timeLabel}` : ""}
              </div>
              <div style={{ color: "var(--fg)", whiteSpace: "pre-wrap" }}>{item.content}</div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function MessageItem({
  message,
  profileId,
  endpoint,
  resolveMediaUrl,
  brandName = null,
  defaultCotExpanded = false,
  isLoadingDetail,
  onRequestDetail,
  canStopTools,
  onStopTools,
  onResearchPlanDecision,
  onPreviewImage,
  onReply,
  onRetry,
  onNotice,
}: {
  message: ChatMessage;
  profileId: string;
  endpoint: string;
  resolveMediaUrl: (rawUrl: string) => string;
  brandName?: string | null;
  defaultCotExpanded?: boolean;
  isLoadingDetail?: boolean;
  onRequestDetail?: (message: ChatMessage) => Promise<void> | void;
  canStopTools?: boolean;
  onStopTools?: () => void;
  onResearchPlanDecision?: (
    toolCallId: string,
    decision: ResearchPlanDecision,
    feedback?: string,
  ) => Promise<unknown>;
  onPreviewImage?: (uri: string) => void;
  onReply?: (message: ChatMessage) => void;
  onRetry?: (message: ChatMessage) => void;
  onNotice?: (message: string) => void;
}) {
  const [copied, setCopied] = useState(false);

  if (message.role === "compressedGroup") {
    return <CompressedGroupCard message={message} />;
  }

  const isUser = message.role === "user";
  const isSystem = message.role === "system";
  const isStreaming = message.streamStatus === "streaming";
  const text = contentToText(message.content);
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

  const handleCopy = async () => {
    if (!text) return;
    const ok = await copyTextToClipboard(text);
    if (!ok) return;
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1600);
  };

  if (isUser) {
    const userTime = formatMessageTime(message.createdAt);
    return (
      <article className="msg-user-wrap">
        <div className="msg-user-bubble">
          {userImages.length > 0 ? (
            <div className="msg-thumb-grid">
              {userImages.map((img, idx) => {
                const uri = resolveMediaUrl(img);
                return (
                  <button
                    key={idx}
                    aria-label="查看大图"
                    onClick={() => onPreviewImage?.(uri)}
                    style={{ border: "none", background: "transparent", padding: 0 }}
                    type="button"
                  >
                    <img alt={`用户附件图片 ${idx + 1}`} className="msg-user-thumb" src={uri} />
                  </button>
                );
              })}
            </div>
          ) : null}
          {text ? <div>{text}</div> : null}
        </div>

        <div className="msg-meta-row">
          {userTime ? <span className="num-mono">{userTime}</span> : null}
          {text ? (
            <button
              aria-label={copied ? "已复制" : "复制消息"}
              className={`msg-action-link ${copied ? "msg-action-link--success" : ""}`}
              onClick={() => void handleCopy()}
              type="button"
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
          ) : null}
          {onReply ? (
            <button
              aria-label="引用消息"
              className="msg-action-link"
              onClick={() => onReply(message)}
              type="button"
            >
              <Reply size={13} />
              <span>引用</span>
            </button>
          ) : null}
        </div>
      </article>
    );
  }

  const richHasTextPart = Boolean(
    richPayload?.parts.some((part) => part.type === "text" && part.text.trim().length > 0),
  );
  const richHasImagePart = Boolean(richPayload?.parts.some((part) => part.type === "image"));
  const metricParts = !isStreaming ? buildMetricsSummary(message) : [];

  return (
    <article className="msg-assistant-wrap">
      <div className="msg-assistant-header">
        <div className="msg-assistant-identity">
          <span className="msg-avatar">{isSystem ? "SYS" : "AI"}</span>
          <span className="msg-role-name">
            {isSystem ? "系统提示" : formatAssistantName(brandName)}
          </span>
          {isStreaming ? <Loader2 className="spin" color="var(--primary)" size={14} /> : null}
        </div>
      </div>

      {onResearchPlanDecision ? (
        <ResearchPlanApprovalCard events={toolEvents} onDecision={onResearchPlanDecision} />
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
          toolEvents={toolEvents}
        />
      ) : null}

      {richPayload ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {!richHasTextPart && text ? (
            <RichMarkdown
              onPreviewImage={onPreviewImage}
              resolveMediaUrl={resolveMediaUrl}
              text={text}
            />
          ) : null}
          {richPayload.parts.map((part, idx) => {
            if (part.type === "text") {
              if (!part.text.trim()) return null;
              return (
                <RichMarkdown
                  key={`rich-text-${idx}`}
                  onPreviewImage={onPreviewImage}
                  resolveMediaUrl={resolveMediaUrl}
                  text={part.text}
                />
              );
            }
            const uri = resolveMediaUrl(part.url);
            return (
              <div key={`rich-img-${idx}`} className="msg-image-card">
                <button
                  aria-label="预览生成图片"
                  className="msg-image-btn"
                  onClick={() => onPreviewImage?.(uri)}
                  type="button"
                >
                  <img alt={part.alt || part.title || "生成图片"} src={uri} />
                </button>
                <div className="msg-image-caption">
                  <ImageIcon size={14} />
                  <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {part.title || part.alt || "点击全屏预览 / 另存为"}
                  </span>
                  {part.sourceLabel ? <Badge label={part.sourceLabel} tone="signal" /> : null}
                </div>
              </div>
            );
          })}
        </div>
      ) : text ? (
        <RichMarkdown
          onPreviewImage={onPreviewImage}
          resolveMediaUrl={resolveMediaUrl}
          text={text}
        />
      ) : isStreaming ? (
        <div className="msg-streaming-placeholder">
          {hasTimeline ? "正在整理回复…" : "正在生成…"}
        </div>
      ) : null}

      {!richHasImagePart && generatedImages.length > 0 ? (
        <div className="msg-generated-grid">
          {generatedImages.map((img, idx) => {
            const rawUrl =
              img.url ||
              (img.base64 ? `data:${img.mime || "image/png"};base64,${img.base64}` : "");
            if (!rawUrl) return null;
            const uri = resolveMediaUrl(rawUrl);
            return (
              <div key={idx} className="msg-image-card">
                <button
                  aria-label="预览生成图片"
                  className="msg-image-btn"
                  onClick={() => onPreviewImage?.(uri)}
                  type="button"
                >
                  <img alt={img.revisedPrompt || `生成图片 ${idx + 1}`} src={uri} />
                </button>
                <div className="msg-image-caption">
                  <ImageIcon size={14} />
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {img.revisedPrompt || "点击全屏预览 / 另存为"}
                  </span>
                </div>
              </div>
            );
          })}
        </div>
      ) : null}

      {artifacts.length > 0 ? (
        <div className="msg-artifacts-list">
          {artifacts.map((artifact) => {
            const expiresAt = artifact.expiresAt ? new Date(artifact.expiresAt) : null;
            const expired =
              Boolean(artifact.expired) ||
              (expiresAt ? !Number.isNaN(expiresAt.getTime()) && expiresAt.getTime() <= Date.now() : false);
            const rawDownload = unwrapMediaUrl(artifact.downloadUrl);

            return (
              <button
                key={artifact.id}
                className="msg-artifact-card"
                disabled={expired}
                onClick={() => {
                  if (expired) return;
                  void saveRemoteAsset({
                    profileId,
                    endpoint,
                    url: rawDownload,
                    suggestedName: artifact.fileName,
                  }).then((res) => {
                    if (res.ok) onNotice?.(`已保存「${artifact.fileName}」。`);
                    else if (!res.cancelled) onNotice?.(res.message);
                  });
                }}
                type="button"
              >
                <FileDown
                  color={expired ? "var(--tertiary-fg)" : "var(--signal-text)"}
                  size={18}
                />
                <div className="msg-artifact-meta">
                  <div className="msg-artifact-name">{artifact.fileName}</div>
                  <div className="msg-artifact-sub num-mono">
                    {formatBytes(artifact.sizeBytes)}
                    {artifact.mimeType ? ` · ${artifact.mimeType}` : ""}
                  </div>
                </div>
                <Badge label={expired ? "已过期" : "下载"} tone={expired ? "neutral" : "signal"} />
              </button>
            );
          })}
        </div>
      ) : null}

      {message.streamError ? (
        <div className="notice-banner notice-banner--error" role="alert">
          <span>{message.streamError}</span>
        </div>
      ) : null}

      {!isStreaming && (text || onRetry || metricParts.length > 0) ? (
        <div className="msg-meta-row" style={{ flexWrap: "wrap" }}>
          {metricParts.length > 0 ? (
            <span className="num-mono">{metricParts.join(" · ")}</span>
          ) : null}
          {text ? (
            <button
              aria-label={copied ? "已复制" : "复制消息"}
              className={`msg-action-link ${copied ? "msg-action-link--success" : ""}`}
              onClick={() => void handleCopy()}
              type="button"
            >
              {copied ? <Check size={13} /> : <Copy size={13} />}
              <span>{copied ? "已复制" : "复制"}</span>
            </button>
          ) : null}
          {onReply ? (
            <button
              aria-label="引用消息"
              className="msg-action-link"
              onClick={() => onReply(message)}
              type="button"
            >
              <Reply size={13} />
              <span>引用</span>
            </button>
          ) : null}
          {onRetry && typeof message.id === "number" ? (
            <button
              aria-label="重新生成回复"
              className="msg-action-link"
              onClick={() => onRetry(message)}
              type="button"
            >
              <RefreshCw size={13} />
              <span>重试</span>
            </button>
          ) : null}
        </div>
      ) : null}
    </article>
  );
}
