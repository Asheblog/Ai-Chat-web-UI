import {
  buildInterleavedCotNodes,
  buildToolStepTitle,
  resolveToolDisplay,
  type ToolDisplayIconKey,
} from "@aichat/shared/cot-timeline";
import {
  buildCotTimelineSummary,
  resolveCotTimelineLevel,
  toggleCotTimelineLevel,
  type CotTimelineLevel,
  type CotTimelineSummary,
} from "@aichat/shared/cot-timeline-view";
import { stripToolProgressFromReasoning } from "@aichat/shared/strip-tool-progress-from-reasoning";
import type { ToolCallStatus, WebSearchHit } from "@aichat/shared/chat-stream-contract";
import { describeToolEvent, resolveReasoningOffsetStart, type ToolEvent } from "@aichat/shared/tool-events";
import {
  buildToolOperationIndex,
  buildToolOperationSummary,
  type ToolOperationIndex,
  type ToolOperationRecord,
  type ToolOperationRecovery,
  type ToolOperationRelation,
  type ToolOperationSummary,
} from "@aichat/shared/tool-operations";

export type CotReasoningStep = {
  kind: "reasoning";
  key: string;
  title: string;
  text: string;
  charStart: number;
  charEnd: number;
  ordinal: number;
};

export type CotToolStep = {
  kind: "tool";
  key: string;
  record: ToolOperationRecord;
  children: ToolOperationRecord[];
  title: string;
  iconKey: ToolDisplayIconKey;
  summaryText: string | null;
};

export type CotToolGroupStep = {
  kind: "toolGroup";
  key: string;
  label: string;
  iconKey: ToolDisplayIconKey;
  summaryText: string;
  status: ToolCallStatus;
  items: CotToolStep[];
};

export type CotTimelineStep = CotReasoningStep | CotToolStep | CotToolGroupStep;

export type CotSummaryTone = "active" | "success" | "warning" | "danger" | "neutral";

export type CotTimelineSummaryView = {
  headline: string;
  subline: string | null;
  tone: CotSummaryTone;
  stepCount: number;
  totalToolCount: number;
  activeCount: number;
  failedCount: number;
  ariaLabel: string;
  summary: CotTimelineSummary;
  operationSummary: ToolOperationSummary;
};

export type CotTimelineViewModel = {
  hasContent: boolean;
  summaryView: CotTimelineSummaryView;
  steps: CotTimelineStep[];
  expandableKeys: string[];
  autoExpandKeys: Set<string>;
  reasoningKeys: Set<string>;
  lastReasoningKey: string | null;
  index: ToolOperationIndex;
};

export type CotExpandState = {
  timelineLevel: CotTimelineLevel | null;
  allItemsDefault: boolean | null;
  itemExpanded: Record<string, boolean>;
};

export type NormalizedSearchHit = {
  title: string;
  url: string;
  host: string;
  snippet: string | null;
  imageUrl?: string;
  thumbnailUrl?: string;
  originImageUrl?: string;
  imageAlt?: string;
  rerankScore?: number;
};

export type ReadUrlDetail = {
  title: string | null;
  url: string | null;
  host: string | null;
  siteName: string | null;
  wordCount: number | null;
  excerpt: string | null;
};

export type PythonRunnerDetail = {
  code: string | null;
  input: string | null;
  stdout: string | null;
  stderr: string | null;
  exitCode: number | null;
  durationMs: number | null;
};

export type ToolDetailView = {
  toolKind: "web_search" | "read_url" | "python_runner" | "generic";
  errorText: string | null;
  argumentsText: string | null;
  resultText: string | null;
  webSearchHits: NormalizedSearchHit[];
  isImageSearch?: boolean;
  isImageSearchEmpty?: boolean;
  readUrl: ReadUrlDetail | null;
  python: PythonRunnerDetail | null;
  recovery: ToolOperationRecovery;
  degraded: boolean;
  truncated: boolean;
  relation: ToolOperationRelation;
};

const MERGEABLE_TOOLS = new Set(["web_search", "read_url", "reverse_image_search"]);

function readNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

export function isSafeExternalUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  return /^https?:\/\//i.test(url.trim());
}

export function formatDisplayHost(url: string): string {
  const trimmed = url.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.hostname.replace(/^www\./i, "") || trimmed;
  } catch {
    return trimmed.replace(/^https?:\/\/(www\.)?/i, "").split("/")[0] || trimmed;
  }
}

export function formatPrettyPayload(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return null;
    if ((trimmed.startsWith("{") && trimmed.endsWith("}")) || (trimmed.startsWith("[") && trimmed.endsWith("]"))) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return trimmed;
      }
    }
    return trimmed;
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}

export function truncateLinesPreview(
  text: string,
  maxLines = 6,
  maxChars = 420,
): { preview: string; isTruncated: boolean } {
  const normalized = text.trim();
  if (!normalized) return { preview: "", isTruncated: false };
  const lines = normalized.split(/\r?\n/);
  let truncated = false;
  let joined = normalized;
  if (lines.length > maxLines) {
    joined = lines.slice(0, maxLines).join("\n");
    truncated = true;
  }
  if (joined.length > maxChars) {
    joined = `${joined.slice(0, maxChars).trimEnd()}…`;
    truncated = true;
  } else if (truncated) {
    joined = `${joined.trimEnd()}…`;
  }
  return { preview: joined, isTruncated: truncated };
}

export function formatDurationShort(seconds: number | null | undefined): string | null {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.max(1, Math.round(seconds));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const rem = total % 60;
  return rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`;
}

/**
 * 推理段标题上限：含省略号不超过 30 个 Unicode 码点（GLOSSARY「Cot Timeline」/ ADR-0044）。
 * 与 Web 的 reasoning-summary 规则一致：按码点而不是 UTF-16 单元计数，emoji 不翻倍。
 */
export const REASONING_SUMMARY_MAX_LENGTH = 30;

/** 短于此码点长度的句子不当作段意，继续找更长的句子。 */
const MIN_INFORMATIVE_LENGTH = 6;

const FENCED_CODE = /```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g;
const CODE_BODY = /(?:```|~~~)[^\n]*\n([\s\S]*?)(?:(?:```|~~~)|$)/g;
const IMAGE_MARKER = /!\[([^\]]*)\]\([^)]*\)/g;
const LINK_MARKER = /\[([^\]]+)\]\([^)]*\)/g;
const INLINE_CODE_MARKER = /`([^`\n]*)`/g;
const HTML_TAG = /<[^>\n]+>/g;
const HEADING_MARKER = /^#{1,6}\s+/;
const BLOCKQUOTE_MARKER = /^>\s?/;
const LIST_MARKER = /^(?:[-*+]|\d+[.)])\s+/;
const EMPHASIS_PAIR = /(\*\*|__|~~)(.+?)\1/g;
const ITALIC_MARKER = /\*([^*\n]+)\*/g;
const SENTENCE_BREAK = /[。！？!?；;]+/;
const TRAILING_PUNCTUATION = /[。．.！!？?；;，,、：:\s]+$/;
const SOFT_BREAK = /[，,、；;：:\s]/;
const LEADING_BOILERPLATE_TOKEN =
  /^(?:好的|好|嗯+|哦|收到|了解|明白|没问题|当然|行|okay|ok)(?=[，,、。.!！？?？:：;\s]|$)/i;
const LEADING_SEPARATORS = /^[，,、。.!！？?？:：;\s]+/;

const toCodepoints = (value: string): string[] => Array.from(value);

const collapseWhitespace = (value: string): string => value.replace(/\s+/g, " ").trim();

const stripInlineMarkup = (line: string): string =>
  line
    .replace(HEADING_MARKER, "")
    .replace(BLOCKQUOTE_MARKER, "")
    .replace(LIST_MARKER, "")
    .replace(EMPHASIS_PAIR, "$2")
    .replace(ITALIC_MARKER, "$1")
    .replace(INLINE_CODE_MARKER, "$1")
    .replace(IMAGE_MARKER, "$1")
    .replace(LINK_MARKER, "$1")
    .replace(HTML_TAG, " ")
    .replace(/\|/g, " ");

const toCleanLines = (text: string): string[] => {
  if (!text) return [];
  return text
    .replace(FENCED_CODE, "\n")
    .split(/\r?\n/)
    .map((line) => collapseWhitespace(stripInlineMarkup(line)))
    .filter((line) => line.length > 0);
};

const toSentences = (lines: string[]): string[] => {
  const sentences: string[] = [];
  for (const line of lines) {
    for (const piece of line.split(SENTENCE_BREAK)) {
      const sentence = piece.trim();
      if (sentence) sentences.push(sentence);
    }
  }
  return sentences;
};

const stripLeadingBoilerplate = (sentence: string): string => {
  let rest = sentence.trim();
  for (;;) {
    const next = rest
      .replace(LEADING_BOILERPLATE_TOKEN, "")
      .replace(LEADING_SEPARATORS, "")
      .trim();
    if (next === rest) return rest;
    rest = next;
    if (!rest) return "";
  }
};

const pickLeadSentence = (lines: string[]): string | null => {
  const candidates = toSentences(lines)
    .map(stripLeadingBoilerplate)
    .filter((sentence) => sentence.length > 0);
  if (candidates.length === 0) return null;
  return (
    candidates.find((sentence) => toCodepoints(sentence).length >= MIN_INFORMATIVE_LENGTH) ??
    candidates[0]
  );
};

/** 正文里没有可用句子时，才退回首个围栏代码块的首个非空行（保留标识符原文）。 */
const firstCodeLine = (text: string): string | null => {
  if (!text) return null;
  const pattern = new RegExp(CODE_BODY.source, "g");
  let match: RegExpExecArray | null = pattern.exec(text);
  while (match !== null) {
    for (const raw of match[1].split(/\r?\n/)) {
      const line = collapseWhitespace(raw);
      if (line) return line;
    }
    match = pattern.exec(text);
  }
  return null;
};

const trimTrailingPunctuation = (value: string): string => value.replace(TRAILING_PUNCTUATION, "").trim();

const fitToReasoningTitleBudget = (value: string, maxLength: number): string => {
  const chars = toCodepoints(collapseWhitespace(trimTrailingPunctuation(value)));
  if (chars.length === 0) return "";
  if (chars.length <= maxLength) return chars.join("");

  const budget = maxLength - 1;
  const head = chars.slice(0, budget);
  let cut = head;
  const minBreak = Math.ceil(budget / 2);
  for (let index = head.length - 1; index >= minBreak; index -= 1) {
    if (!SOFT_BREAK.test(head[index])) continue;
    const candidate = toCodepoints(trimTrailingPunctuation(head.slice(0, index).join("")));
    if (candidate.length >= 4) {
      cut = candidate;
      break;
    }
  }
  const sentence = trimTrailingPunctuation(cut.join(""));
  return `${sentence || cut.join("")}…`;
};

export function summarizeReasoningText(text: string, ordinal: number): string {
  const raw = typeof text === "string" ? text : "";
  const lead = pickLeadSentence(toCleanLines(raw));
  const code = lead ? null : firstCodeLine(raw);
  const title = lead
    ? fitToReasoningTitleBudget(lead, REASONING_SUMMARY_MAX_LENGTH)
    : code
      ? fitToReasoningTitleBudget(code, REASONING_SUMMARY_MAX_LENGTH)
      : "";
  return title || `第 ${ordinal} 段推理`;
}

function resolveRecordToolType(record: ToolOperationRecord): string {
  return record.identifier || record.apiName || record.tool || "";
}

function countRecordHits(record: ToolOperationRecord): number {
  const event = record.event;
  if (typeof event.details?.hitsCount === "number") return event.details.hitsCount;
  if (Array.isArray(event.hits)) return event.hits.length;
  const json = asObject(event.resultJson);
  if (json && Array.isArray(json.hits)) return json.hits.length;
  return 0;
}

function aggregateRecordsStatus(records: ToolOperationRecord[]): ToolCallStatus {
  if (records.length === 0) return "success";
  if (records.some((r) => r.status === "running" || r.status === "pending")) return "running";
  if (records.every((r) => r.status === "error" || r.status === "rejected" || r.status === "aborted")) {
    return "error";
  }
  return "success";
}

function buildSearchGroupSummary(searches: ToolOperationRecord[], autoReads: ToolOperationRecord[]): string {
  const engineCount = searches.length;
  const doneCount = searches.filter((r) => r.status === "success").length;
  const runningCount = searches.filter((r) => r.status === "running" || r.status === "pending").length;
  const errorCount = searches.filter(
    (r) => r.status === "error" || r.status === "rejected" || r.status === "aborted",
  ).length;
  const parts: string[] = [];

  if (runningCount > 0) {
    parts.push(`并行搜索 ${engineCount} 个引擎，${doneCount}/${engineCount} 完成`);
  } else {
    const totalHits = searches.reduce((sum, r) => sum + countRecordHits(r), 0);
    if (errorCount > 0) {
      parts.push(`搜索 ${engineCount} 个引擎，命中 ${totalHits} 条，${errorCount} 个失败`);
    } else {
      parts.push(`搜索 ${engineCount} 个引擎，命中 ${totalHits} 条`);
    }
  }

  if (autoReads.length > 0) {
    const readDone = autoReads.filter((r) => r.status === "success").length;
    const readRunning = autoReads.filter((r) => r.status === "running" || r.status === "pending").length;
    if (readRunning > 0) {
      parts.push(`自动读取 ${autoReads.length} 个网页，${readDone}/${autoReads.length} 完成`);
    } else {
      parts.push(`自动读取 ${autoReads.length} 个网页`);
    }
  }

  return parts.join("，");
}

function buildReadGroupSummary(reads: ToolOperationRecord[]): string {
  const doneCount = reads.filter((r) => r.status === "success").length;
  const runningCount = reads.filter((r) => r.status === "running" || r.status === "pending").length;
  if (runningCount > 0) {
    return `读取 ${reads.length} 个网页，${doneCount}/${reads.length} 完成`;
  }
  return `已读取 ${reads.length} 个网页`;
}

/** 收集一条记录的全部后代（含多级嵌套），按台账子记录顺序深度优先。 */
export function collectRecordDescendants(
  rootId: string,
  index: ToolOperationIndex,
): ToolOperationRecord[] {
  const byId = new Map(index.records.map((r) => [r.id, r]));
  const result: ToolOperationRecord[] = [];
  const visited = new Set<string>([rootId]);

  const walk = (parentId: string) => {
    const childIds = index.children[parentId] ?? [];
    for (const childId of childIds) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      const child = byId.get(childId);
      if (!child) continue;
      result.push(child);
      walk(childId);
    }
  };

  walk(rootId);
  return result;
}

function buildToolStep(record: ToolOperationRecord, index: ToolOperationIndex): CotToolStep {
  const children = collectRecordDescendants(record.id, index);
  const toolType = resolveRecordToolType(record);
  const display = resolveToolDisplay(toolType);
  const title = buildToolStepTitle(record.event);
  const summaryParts: string[] = [];
  const ownSummary = readNonEmptyString(record.event.summary);
  if (ownSummary) {
    summaryParts.push(ownSummary);
  } else if (children.length > 0) {
    const doneCount = children.filter((c) => c.outcome === "succeeded").length;
    const activeCount = children.filter((c) => c.outcome === "in_flight").length;
    const failedCount = children.filter((c) => c.outcome === "failed").length;
    if (activeCount > 0) {
      summaryParts.push(`${children.length} 个子步骤 · ${doneCount}/${children.length} 完成`);
    } else if (failedCount > 0) {
      summaryParts.push(`${children.length} 个子步骤 · ${failedCount} 个失败`);
    } else {
      summaryParts.push(`${children.length} 个子步骤已完成`);
    }
  }
  if (readNonEmptyString(record.event.error)) {
    summaryParts.push(`错误：${record.event.error!.trim()}`);
  }

  return {
    kind: "tool",
    key: `op:${record.id}`,
    record,
    children,
    title,
    iconKey: display.iconKey,
    summaryText: summaryParts.length > 0 ? summaryParts.join(" · ") : null,
  };
}

function isSearchToolType(toolType: string): boolean {
  return toolType === "web_search" || toolType === "reverse_image_search";
}

function pushToolsAtOffset(
  steps: CotTimelineStep[],
  recordsAtOffset: ToolOperationRecord[],
  index: ToolOperationIndex,
  offsetKey: string,
) {
  const searchRecords = recordsAtOffset.filter((r) => isSearchToolType(resolveRecordToolType(r)));
  const readRecords = recordsAtOffset.filter((r) => resolveRecordToolType(r) === "read_url");
  const otherRecords = recordsAtOffset.filter((r) => !MERGEABLE_TOOLS.has(resolveRecordToolType(r)));

  if (searchRecords.length > 0 && readRecords.length > 0) {
    const combined = [...searchRecords, ...readRecords];
    const items = combined.map((r) => buildToolStep(r, index));
    const display = resolveToolDisplay("web_search");
    steps.push({
      kind: "toolGroup",
      key: `grp:web_search:${offsetKey}`,
      label: display.label,
      iconKey: display.iconKey,
      summaryText: buildSearchGroupSummary(searchRecords, readRecords),
      status: aggregateRecordsStatus(combined),
      items,
    });
  } else if (searchRecords.length >= 2) {
    const items = searchRecords.map((r) => buildToolStep(r, index));
    const display = resolveToolDisplay("web_search");
    steps.push({
      kind: "toolGroup",
      key: `grp:web_search:${offsetKey}`,
      label: display.label,
      iconKey: display.iconKey,
      summaryText: buildSearchGroupSummary(searchRecords, []),
      status: aggregateRecordsStatus(searchRecords),
      items,
    });
  } else {
    for (const record of searchRecords) {
      steps.push(buildToolStep(record, index));
    }
    if (readRecords.length >= 2) {
      const items = readRecords.map((r) => buildToolStep(r, index));
      const display = resolveToolDisplay("read_url");
      steps.push({
        kind: "toolGroup",
        key: `grp:read_url:${offsetKey}`,
        label: display.label,
        iconKey: display.iconKey,
        summaryText: buildReadGroupSummary(readRecords),
        status: aggregateRecordsStatus(readRecords),
        items,
      });
    } else {
      for (const record of readRecords) {
        steps.push(buildToolStep(record, index));
      }
    }
  }

  for (const record of otherRecords) {
    steps.push(buildToolStep(record, index));
  }
}

export function buildCotTimelineViewModel({
  reasoningRaw,
  toolEvents,
  isStreaming = false,
  reasoningDurationSeconds = null,
}: {
  reasoningRaw: string;
  toolEvents: ToolEvent[];
  isStreaming?: boolean;
  reasoningDurationSeconds?: number | null;
}): CotTimelineViewModel {
  const raw = typeof reasoningRaw === "string" ? reasoningRaw : "";
  const safeEvents = Array.isArray(toolEvents) ? toolEvents : [];
  const index = buildToolOperationIndex(safeEvents);
  const operationSummary = buildToolOperationSummary(index);
  const rawInterleaved = buildInterleavedCotNodes(raw, safeEvents);
  const summary = buildCotTimelineSummary(rawInterleaved);

  const topLevelRecords = index.records.filter((r) => r.relation !== "child");
  const offsetGroups = new Map<number, ToolOperationRecord[]>();
  const noOffsetRecords: ToolOperationRecord[] = [];

  for (const record of topLevelRecords) {
    const offset = resolveReasoningOffsetStart(record.event);
    if (offset != null) {
      const group = offsetGroups.get(offset);
      if (group) group.push(record);
      else offsetGroups.set(offset, [record]);
    } else {
      noOffsetRecords.push(record);
    }
  }

  const steps: CotTimelineStep[] = [];
  let reasoningOrdinal = 0;

  const pushReasoning = (charStart: number, charEnd: number) => {
    if (charEnd <= charStart) return;
    const text = stripToolProgressFromReasoning(raw.slice(charStart, charEnd));
    if (!text) return;
    reasoningOrdinal += 1;
    steps.push({
      kind: "reasoning",
      key: `r:${charStart}`,
      title: summarizeReasoningText(text, reasoningOrdinal),
      text,
      charStart,
      charEnd,
      ordinal: reasoningOrdinal,
    });
  };

  let prevOffset = 0;
  const sortedOffsets = Array.from(offsetGroups.keys()).sort((a, b) => a - b);
  for (const offset of sortedOffsets) {
    const effectiveOffset = Math.min(offset, raw.length);
    pushReasoning(prevOffset, effectiveOffset);
    pushToolsAtOffset(steps, offsetGroups.get(offset) ?? [], index, String(offset));
    prevOffset = Math.max(prevOffset, effectiveOffset);
  }

  pushReasoning(prevOffset, raw.length);

  if (noOffsetRecords.length > 0) {
    for (const record of noOffsetRecords) {
      steps.push(buildToolStep(record, index));
    }
  }

  const expandableKeys: string[] = [];
  const autoExpandKeys = new Set<string>();
  const reasoningKeys = new Set<string>();
  let lastReasoningKey: string | null = null;

  for (const step of steps) {
    if (step.kind === "reasoning") {
      lastReasoningKey = step.key;
      expandableKeys.push(step.key);
      reasoningKeys.add(step.key);
    } else if (step.kind === "tool") {
      expandableKeys.push(step.key);
      if (step.record.outcome === "in_flight") {
        autoExpandKeys.add(step.key);
      }
    } else {
      expandableKeys.push(step.key);
      if (step.status === "running") {
        autoExpandKeys.add(step.key);
      }
    }
  }

  if (isStreaming && lastReasoningKey) {
    autoExpandKeys.add(lastReasoningKey);
  }

  const summaryView = buildSummaryView({
    steps,
    topLevelRecords,
    summary,
    operationSummary,
    index,
    isStreaming,
    reasoningDurationSeconds,
  });

  return {
    // 推理被折叠/未保存时后端仍会给出耗时：过程入口按 Web 的做法保留一行「思考 4s」。
    hasContent: steps.length > 0 || formatDurationShort(reasoningDurationSeconds) !== null,
    summaryView,
    steps,
    expandableKeys,
    autoExpandKeys,
    reasoningKeys,
    lastReasoningKey,
    index,
  };
}

function buildSummaryView({
  steps,
  topLevelRecords,
  summary,
  operationSummary,
  index,
  isStreaming,
  reasoningDurationSeconds,
}: {
  steps: CotTimelineStep[];
  topLevelRecords: ToolOperationRecord[];
  summary: CotTimelineSummary;
  operationSummary: ToolOperationSummary;
  index: ToolOperationIndex;
  isStreaming: boolean;
  reasoningDurationSeconds: number | null;
}): CotTimelineSummaryView {
  const isActive = isStreaming || summary.activeCount > 0 || operationSummary.inFlight > 0;
  const durationLabel = formatDurationShort(reasoningDurationSeconds);

  let activeRecord: ToolOperationRecord | null = null;
  for (let i = index.records.length - 1; i >= 0; i -= 1) {
    if (index.records[i].outcome === "in_flight") {
      activeRecord = index.records[i];
      break;
    }
  }

  const toolCounts = new Map<string, number>();
  for (const record of topLevelRecords) {
    const label = describeToolEvent(record.event);
    toolCounts.set(label, (toolCounts.get(label) ?? 0) + 1);
  }
  const toolHeadlineParts = Array.from(toolCounts.entries()).map(
    ([label, count]) => `${label} ${count} 次`,
  );

  const headlineParts: string[] = [];
  if (isActive) {
    if (activeRecord) {
      const actionVerb = activeRecord.status === "pending" ? "等待确认" : "执行中";
      headlineParts.push(`${actionVerb}…`);
      headlineParts.push(buildToolStepTitle(activeRecord.event));
    } else {
      headlineParts.push(durationLabel ? `思考中 ${durationLabel}` : "思考中…");
      if (toolHeadlineParts.length > 0) headlineParts.push(...toolHeadlineParts.slice(0, 2));
    }
  } else {
    if (durationLabel) {
      headlineParts.push(`思考 ${durationLabel}`);
    } else if (summary.reasoningCount > 0) {
      headlineParts.push(summary.reasoningCount > 1 ? `思考 ${summary.reasoningCount} 段` : "深度思考");
    }
    if (toolHeadlineParts.length > 0) {
      headlineParts.push(...toolHeadlineParts.slice(0, 2));
    } else if (operationSummary.totalOperations > 0) {
      headlineParts.push(`工具调用 ${operationSummary.totalOperations} 次`);
    }
    if (headlineParts.length === 0) {
      headlineParts.push(`过程时间轴 · ${steps.length} 步`);
    }
  }

  const sublineParts: string[] = [];
  // 「搜索 N 次 / 读取 N 篇」是事件口径，顶栏的「联网搜索 N 次」是父调用口径；
  // 两者并排会出现「1 次」与「14 次」自相矛盾，这里只补命中、失败这类增量事实，
  // 嵌套深度单独用「子任务」表达（ADR-0044：父调用与子任务分开计数）。
  const pushIncrementalChips = (chips: readonly string[]) => {
    for (const chip of chips) {
      if (chip.startsWith("搜索 ") || chip.startsWith("读取 ")) continue;
      sublineParts.push(chip);
    }
  };

  if (isActive) {
    if (activeRecord) pushIncrementalChips(summary.detailChips);
  } else {
    pushIncrementalChips(summary.detailChips);
  }
  if (operationSummary.subtasks > 0) sublineParts.push(`子任务 ${operationSummary.subtasks} 次`);
  if (!isActive) {
    if (operationSummary.degraded > 0) sublineParts.push(`降级 ${operationSummary.degraded} 项`);
    if (operationSummary.orphans > 0) sublineParts.push(`归属未知 ${operationSummary.orphans} 项`);
    if (operationSummary.ambiguous > 0) {
      sublineParts.push(`父调用歧义 ${operationSummary.ambiguous} 项`);
    }
  }

  let tone: CotSummaryTone = "neutral";
  if (isActive) tone = "active";
  else if (operationSummary.failedOperations > 0) tone = "danger";
  else if (
    operationSummary.rejected > 0 ||
    operationSummary.aborted > 0 ||
    operationSummary.degraded > 0 ||
    operationSummary.orphans > 0 ||
    operationSummary.ambiguous > 0
  ) {
    tone = "warning";
  } else {
    tone = "success";
  }

  return {
    headline: headlineParts.join(" · "),
    subline: sublineParts.length > 0 ? sublineParts.join(" · ") : null,
    tone,
    stepCount: steps.length,
    totalToolCount: operationSummary.totalOperations,
    activeCount: summary.activeCount,
    failedCount: operationSummary.failedOperations,
    // 无障碍名称要覆盖按钮上真正的可见文字（headline/subline），
    // 并且只数渲染出来的步骤，不用含嵌套事件的节点总数。
    ariaLabel: [
      headlineParts.join(" · "),
      steps.length > 0 ? `过程 ${steps.length} 步` : null,
      operationSummary.subtasks > 0 ? `子任务 ${operationSummary.subtasks} 次` : null,
      operationSummary.failedOperations > 0
        ? `失败 ${operationSummary.failedOperations} 次`
        : null,
      operationSummary.orphans + operationSummary.ambiguous > 0
        ? `归属未知 ${operationSummary.orphans + operationSummary.ambiguous} 项`
        : null,
    ]
      .filter((part): part is string => Boolean(part))
      .join("，"),
    summary,
    operationSummary,
  };
}

export function createInitialExpandState(): CotExpandState {
  return {
    timelineLevel: null,
    allItemsDefault: null,
    itemExpanded: {},
  };
}

export function resolveTimelineLevel(
  state: CotExpandState,
  defaultExpanded: boolean,
): CotTimelineLevel {
  return resolveCotTimelineLevel({
    preference: state.timelineLevel,
    defaultLevel: defaultExpanded ? "outline" : "collapsed",
  });
}

export function toggleTimelineCollapsed(
  state: CotExpandState,
  defaultExpanded: boolean,
): { nextState: CotExpandState; didExpand: boolean } {
  const current = resolveTimelineLevel(state, defaultExpanded);
  const next = toggleCotTimelineLevel(current);
  return {
    nextState: {
      ...state,
      timelineLevel: next,
    },
    didExpand: current === "collapsed" && next !== "collapsed",
  };
}

export function resolveItemExpanded(
  state: CotExpandState,
  key: string,
  autoExpand: boolean,
  defaultExpanded: boolean,
  isReasoning = false,
): boolean {
  if (Object.prototype.hasOwnProperty.call(state.itemExpanded, key)) {
    return state.itemExpanded[key];
  }
  if (state.allItemsDefault !== null) {
    return state.allItemsDefault;
  }
  return autoExpand || (defaultExpanded && isReasoning);
}

export function areAllItemsExpanded(
  state: CotExpandState,
  expandableKeys: readonly string[],
  autoExpandKeys: ReadonlySet<string>,
  defaultExpanded: boolean,
  reasoningKeys: ReadonlySet<string> = new Set(),
): boolean {
  if (expandableKeys.length === 0) return false;
  return expandableKeys.every((key) =>
    resolveItemExpanded(
      state,
      key,
      autoExpandKeys.has(key),
      defaultExpanded,
      reasoningKeys.has(key),
    ),
  );
}

export function toggleAllItemsExpanded(
  state: CotExpandState,
  expandableKeys: readonly string[],
  autoExpandKeys: ReadonlySet<string>,
  defaultExpanded: boolean,
  reasoningKeys: ReadonlySet<string> = new Set(),
): CotExpandState {
  const currentlyAllExpanded = areAllItemsExpanded(
    state,
    expandableKeys,
    autoExpandKeys,
    defaultExpanded,
    reasoningKeys,
  );
  const target = !currentlyAllExpanded;
  return {
    ...state,
    allItemsDefault: target,
    itemExpanded: {},
  };
}

export function toggleSingleItemExpanded(
  state: CotExpandState,
  key: string,
  autoExpand: boolean,
  defaultExpanded: boolean,
  isReasoning = false,
): CotExpandState {
  const current = resolveItemExpanded(state, key, autoExpand, defaultExpanded, isReasoning);
  return {
    ...state,
    itemExpanded: {
      ...state.itemExpanded,
      [key]: !current,
    },
  };
}

export function shouldRequestCotDetail({
  isOpen,
  isStreaming,
  canRequestDetail,
  didRequestOnOpen,
  autoRequestDetail = true,
  manuallyOpened = false,
}: {
  isOpen: boolean;
  isStreaming: boolean;
  canRequestDetail: boolean;
  didRequestOnOpen: boolean;
  autoRequestDetail?: boolean;
  manuallyOpened?: boolean;
}): { shouldRequest: boolean; nextDidRequestOnOpen: boolean } {
  if (isOpen && !isStreaming && canRequestDetail && (autoRequestDetail || manuallyOpened)) {
    if (!didRequestOnOpen) {
      return { shouldRequest: true, nextDidRequestOnOpen: true };
    }
    return { shouldRequest: false, nextDidRequestOnOpen: true };
  }
  if (!isOpen || !canRequestDetail) {
    return { shouldRequest: false, nextDidRequestOnOpen: false };
  }
  return { shouldRequest: false, nextDidRequestOnOpen: didRequestOnOpen };
}

function normalizeHits(rawHits: unknown): NormalizedSearchHit[] {
  if (!Array.isArray(rawHits)) return [];
  const hits: NormalizedSearchHit[] = [];
  for (const item of rawHits) {
    const obj = asObject(item) as WebSearchHit | null;
    if (!obj) continue;
    const url = readNonEmptyString(obj.url) ?? "";
    const title = readNonEmptyString(obj.title) ?? (url || "未命名结果");
    const snippet = readNonEmptyString(obj.snippet);
    if (!url && !title && !snippet) continue;
    const raw = obj as unknown as Record<string, unknown>;
    const pickImageUrl = (...values: unknown[]): string | undefined => {
      for (const value of values) {
        const candidate = readNonEmptyString(value);
        if (candidate && isSafeExternalUrl(candidate)) return candidate;
      }
      return undefined;
    };
    const imageUrl = pickImageUrl(raw.imageUrl, raw.image_url);
    const thumbnailUrl = pickImageUrl(raw.thumbnailUrl, raw.thumbnail_url, raw.thumbnail);
    const originImageUrl = pickImageUrl(raw.originImageUrl, raw.origin_image_url);
    const imageAlt = readNonEmptyString(raw.imageAlt) ?? readNonEmptyString(raw.image_alt) ?? undefined;
    const rawRerank = raw.rerankScore;
    const rerankScore =
      typeof rawRerank === "number" && Number.isFinite(rawRerank) && rawRerank >= 0
        ? rawRerank
        : undefined;
    hits.push({
      title,
      url,
      host: url ? formatDisplayHost(url) : "",
      snippet,
      ...(imageUrl ? { imageUrl } : {}),
      ...(thumbnailUrl ? { thumbnailUrl } : {}),
      ...(originImageUrl ? { originImageUrl } : {}),
      ...(imageAlt ? { imageAlt } : {}),
      ...(rerankScore !== undefined ? { rerankScore } : {}),
    });
  }
  return hits;
}

function tryParseJsonObject(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    return asObject(JSON.parse(trimmed));
  } catch {
    return null;
  }
}

export function extractToolDetailView(record: ToolOperationRecord): ToolDetailView {
  const { event } = record;
  const toolType = resolveRecordToolType(record);
  const details = asObject(event.details);
  const resultJsonObj = asObject(event.resultJson);

  const errorText =
    readNonEmptyString(event.error) ??
    readNonEmptyString(details?.error) ??
    readNonEmptyString(resultJsonObj?.error) ??
    readNonEmptyString(details?.errorCode);

  const rawArgsText = readNonEmptyString(event.argumentsText) ?? readNonEmptyString(details?.argumentsText);
  const argumentsText = formatPrettyPayload(rawArgsText);
  const rawResultText = readNonEmptyString(event.resultText) ?? readNonEmptyString(details?.resultText);
  const resultText = formatPrettyPayload(rawResultText) ?? formatPrettyPayload(event.resultJson);

  if (isSearchToolType(toolType)) {
    const rawHits = Array.isArray(event.hits) && event.hits.length > 0
      ? event.hits : resultJsonObj?.hits ?? event.hits;
    const hits = normalizeHits(rawHits);
    const isImageSearch =
      toolType === "reverse_image_search" || details?.scope === "image";
    const reportedHits = details?.hitsCount ?? (Array.isArray(rawHits) ? rawHits.length : undefined);
    return {
      toolKind: "web_search",
      errorText,
      argumentsText,
      resultText,
      webSearchHits: hits,
      isImageSearch,
      isImageSearchEmpty: isImageSearch && record.status === "success" && hits.length === 0 && reportedHits === 0,
      readUrl: null,
      python: null,
      recovery: record.recovery,
      degraded: record.degraded,
      truncated: record.truncated,
      relation: record.relation,
    };
  }

  if (toolType === "read_url") {
    const parsedArgs = tryParseJsonObject(rawArgsText);
    const url =
      readNonEmptyString(details?.url) ??
      readNonEmptyString(resultJsonObj?.url) ??
      readNonEmptyString(parsedArgs?.url) ??
      readNonEmptyString(event.query);
    const title =
      readNonEmptyString(details?.title) ??
      readNonEmptyString(resultJsonObj?.title) ??
      url;
    const excerpt =
      readNonEmptyString(details?.excerpt) ??
      readNonEmptyString(resultJsonObj?.excerpt) ??
      readNonEmptyString(resultJsonObj?.content) ??
      readNonEmptyString(rawResultText);
    const siteName =
      readNonEmptyString(details?.siteName) ?? readNonEmptyString(resultJsonObj?.siteName);
    const wordCount =
      typeof details?.wordCount === "number" && Number.isFinite(details.wordCount)
        ? details.wordCount
        : typeof resultJsonObj?.wordCount === "number" && Number.isFinite(resultJsonObj.wordCount)
          ? resultJsonObj.wordCount
          : null;

    return {
      toolKind: "read_url",
      errorText,
      argumentsText,
      resultText,
      webSearchHits: [],
      readUrl: {
        title,
        url,
        host: url ? formatDisplayHost(url) : null,
        siteName,
        wordCount,
        excerpt,
      },
      python: null,
      recovery: record.recovery,
      degraded: record.degraded,
      truncated: record.truncated,
      relation: record.relation,
    };
  }

  if (toolType === "python_runner") {
    const parsedArgs = tryParseJsonObject(rawArgsText);
    const code =
      readNonEmptyString(details?.code) ??
      readNonEmptyString(parsedArgs?.code) ??
      readNonEmptyString(parsedArgs?.script);
    const input =
      readNonEmptyString(details?.input) ?? readNonEmptyString(parsedArgs?.input);
    const stdout =
      readNonEmptyString(details?.stdout) ??
      readNonEmptyString(resultJsonObj?.stdout) ??
      (details?.stdout === undefined && resultJsonObj?.stdout === undefined ? rawResultText : null);
    const stderr =
      readNonEmptyString(details?.stderr) ?? readNonEmptyString(resultJsonObj?.stderr);
    const exitCode =
      typeof details?.exitCode === "number"
        ? details.exitCode
        : typeof resultJsonObj?.exitCode === "number"
          ? resultJsonObj.exitCode
          : null;
    const durationMs =
      typeof details?.durationMs === "number"
        ? details.durationMs
        : typeof resultJsonObj?.durationMs === "number"
          ? resultJsonObj.durationMs
          : null;

    return {
      toolKind: "python_runner",
      errorText,
      argumentsText,
      resultText,
      webSearchHits: [],
      readUrl: null,
      python: {
        code,
        input,
        stdout,
        stderr,
        exitCode,
        durationMs,
      },
      recovery: record.recovery,
      degraded: record.degraded,
      truncated: record.truncated,
      relation: record.relation,
    };
  }

  return {
    toolKind: "generic",
    errorText,
    argumentsText,
    resultText,
    webSearchHits: [],
    readUrl: null,
    python: null,
    recovery: record.recovery,
    degraded: record.degraded,
    truncated: record.truncated,
    relation: record.relation,
  };
}

/* ---------------------------------------------------------------------------
 * 消息级展示辅助（MessageBubble 复用；纯函数，便于按公开 seam 做定向回归）
 * ------------------------------------------------------------------------- */

export type CompressedGroupItemView = {
  key: string;
  roleLabel: string;
  timeLabel: string;
  content: string;
};

export type CompressedGroupView = {
  /** 压缩进摘要的历史消息条数：优先真实条目数，其次后端 metadata.compressedCount。 */
  count: number;
  /** 后端持久化的展开状态；Web 用 body.expanded ?? meta.expanded 同源。 */
  initialExpanded: boolean;
  items: CompressedGroupItemView[];
};

const COMPRESSED_ROLE_LABELS: Record<string, string> = {
  user: "用户",
  assistant: "助手",
  system: "系统",
};

/** 压缩组条目的角色标签：与 Web 的 roleLabel 一致，未知角色回落为原文或「消息」。 */
export function resolveCompressedRoleLabel(role: string): string {
  const trimmed = typeof role === "string" ? role.trim() : "";
  if (!trimmed) return "消息";
  return COMPRESSED_ROLE_LABELS[trimmed] ?? trimmed;
}

/** 上下文压缩摘要消息的展示模型：条数、初始展开态与历史条目。 */
export function buildCompressedGroupView({
  compressedMessages,
  metadata,
  expanded,
}: {
  compressedMessages?: ReadonlyArray<unknown> | null;
  metadata?: Record<string, unknown> | null;
  expanded?: boolean | null;
} = {}): CompressedGroupView {
  const items: CompressedGroupItemView[] = [];
  if (Array.isArray(compressedMessages)) {
    for (const raw of compressedMessages) {
      const record = asObject(raw);
      if (!record) continue;
      const id =
        typeof record.id === "number" || typeof record.id === "string" ? String(record.id) : "";
      const role = typeof record.role === "string" ? record.role : "";
      const content = typeof record.content === "string" ? record.content : "";
      const createdAt = typeof record.createdAt === "string" ? record.createdAt : "";
      if (!id && !content) continue;
      items.push({
        // 身份来自消息 id + 创建时间；不掺入下标，重新渲染或补充历史都不会换 key。
        key: `${id || "item"}:${createdAt || "unknown"}`,
        roleLabel: resolveCompressedRoleLabel(role),
        timeLabel: createdAt ? formatMessageTime(createdAt) : "",
        content,
      });
    }
  }

  const metaCount = Number(metadata?.compressedCount);
  const count =
    items.length > 0
      ? items.length
      : Number.isFinite(metaCount) && metaCount > 0
        ? Math.floor(metaCount)
        : 0;

  return { count, initialExpanded: expanded === true, items };
}

/** 消息时间标签：当天只给 HH:MM，跨天补 MM-DD。无效时间返回空串。 */
export function formatMessageTime(raw?: string | null): string {
  if (!raw) return "";
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) return "";
  const now = new Date();
  const sameDay =
    date.getFullYear() === now.getFullYear() &&
    date.getMonth() === now.getMonth() &&
    date.getDate() === now.getDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  const hm = `${pad(date.getHours())}:${pad(date.getMinutes())}`;
  if (sameDay) return hm;
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${hm}`;
}
