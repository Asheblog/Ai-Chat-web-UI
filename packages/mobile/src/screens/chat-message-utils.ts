import {
  appendContentText,
  appendReasoningText,
  contentToText,
  shouldAppendReasoningDelta,
  upsertToolEventFromChunk,
} from "@aichat/shared/stream-message-reducer";
import type { GeneratedImage } from "@aichat/shared/chat-stream-contract";
import { WEB_SEARCH_SCOPE_IDS } from "@aichat/shared/web-search-contract";
import { buildEventKey, mergeAndSortToolEvents, type ToolEvent } from "@aichat/shared/tool-events";

import type { ChatMessage, ChatStreamChunk, StreamMessagePayload } from "../chat-types";
import type { MobileSystemSettings, ReasoningEffort, SkillOptionItem } from "../types/mobile";
import { resolveSkillBindingVersion } from "./chat-skill-utils";

export { contentToText };

export function normalizeMessage(message: ChatMessage): ChatMessage {
  const toolEvents =
    Array.isArray(message.toolEvents) && message.toolEvents.length > 0
      ? mergeAndSortToolEvents(message.toolEvents)
      : undefined;

  const reasoning =
    typeof message.reasoning === "string" && message.reasoning.length > 0
      ? message.reasoning
      : typeof message.streamReasoning === "string" && message.streamReasoning.length > 0
        ? message.streamReasoning
        : message.reasoning;

  return {
    ...message,
    content: contentToText(message.content),
    createdAt: String(message.createdAt),
    reasoning,
    toolEvents,
  };
}

export function appendAssistantContent(messages: ChatMessage[], targetId: number | string, delta: string) {
  return messages.map((message) =>
    message.id === targetId
      ? {
          ...message,
          content: appendContentText(message.content, delta),
          streamStatus: "streaming",
        }
      : message,
  );
}

export function appendAssistantReasoning(
  messages: ChatMessage[],
  targetId: number | string,
  delta: string,
  meta?: Record<string, unknown> | null,
) {
  if (!shouldAppendReasoningDelta(meta)) {
    return messages;
  }

  return messages.map((message) =>
    message.id === targetId
      ? {
          ...message,
          reasoning: appendReasoningText(message.reasoning, delta),
          streamStatus: "streaming",
        }
      : message,
  );
}

export function appendAssistantToolCall(
  messages: ChatMessage[],
  targetId: number | string,
  chunk: ChatStreamChunk,
  sessionId: number,
) {
  return messages.map((message) => {
    if (message.id !== targetId) {
      return message;
    }

    const toolEvents = upsertToolEventFromChunk(message.toolEvents ?? [], chunk, {
      sessionId,
      messageId: message.id,
      reasoningLength: (message.reasoning ?? "").length,
    });

    return {
      ...message,
      toolEvents: mergeAndSortToolEvents(toolEvents),
      streamStatus: "streaming",
    };
  });
}

/**
 * 找到某条 assistant 消息对应的用户消息 id。
 * 优先使用服务端返回的 assistant.parentMessageId；缺失时回退到可见时间线中最近的前一条
 * user 消息（遇到压缩组即停止，避免拿更早的错误提问）。「重新生成」先用它复用已有提问
 * 生成新回复，成功后再调用 /api/chat/regenerate 删除被替换的旧回复，失败时旧答案不丢。
 * 找不到时返回 null，由调用方提示刷新，而不是静默发起错误的重生成。
 */
export function findReplyTargetUserId(
  messages: readonly ChatMessage[],
  assistantId: number | string,
  declaredParentMessageId?: number | null,
): number | null {
  // 后端历史接口已经返回 assistant.parentMessageId（chat-types 尚未声明），
  // 优先用它精确定位提问；压缩历史后可见列表里可能没有对应的 user 消息。
  if (
    typeof declaredParentMessageId === "number" &&
    Number.isInteger(declaredParentMessageId) &&
    declaredParentMessageId > 0
  ) {
    return declaredParentMessageId;
  }

  const assistantIndex = messages.findIndex((message) => message.id === assistantId);
  if (assistantIndex < 0) {
    return null;
  }

  for (let index = assistantIndex - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === "compressedGroup") {
      // 父提问可能被压缩进该组，继续向前找会拿到更早的错误提问。
      return null;
    }
    if (message.role === "user" && typeof message.id === "number") {
      return message.id;
    }
  }

  return null;
}

export function appendAssistantGeneratedImages(
  messages: ChatMessage[],
  targetId: number | string,
  images: GeneratedImage[],
) {
  if (!Array.isArray(images) || images.length === 0) {
    return messages;
  }

  return messages.map((message) => {
    if (message.id !== targetId) {
      return message;
    }
    const existing = message.generatedImages ?? [];
    return {
      ...message,
      generatedImages: [...existing, ...images],
      streamStatus: "streaming",
    };
  });
}

/** 从首条用户消息推导精简标题，与 Web `deriveTitle` 规则保持一致。 */
export function deriveSessionTitle(text: string, maxLength = 30): string {
  const cleaned = text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^\)]*\)/g, " ")
    .replace(/^[#>\-\*\s]+/gm, "")
    .replace(/\n+/g, " ")
    .trim();
  if (!cleaned) return "";
  return cleaned.length > maxLength ? cleaned.slice(0, maxLength) : cleaned;
}

/** 判断会话标题是否仍为默认占位标题。 */
export function isDefaultSessionTitle(title?: string | null): boolean {
  const trimmed = typeof title === "string" ? title.trim() : "";
  return !trimmed || trimmed === "新的对话" || trimmed === "New Chat";
}

/** 引用消息时将引用片段作为 Markdown blockquote 拼入新消息正文，不占用 replyToMessageId。 */
export function formatQuotedReplyContent(
  replyTarget: Pick<ChatMessage, "content">,
  userContent: string,
): string {
  const rawQuote = contentToText(replyTarget.content).trim();
  if (!rawQuote) return userContent;
  const truncated = rawQuote.length > 240 ? `${rawQuote.slice(0, 240)}…` : rawQuote;
  const quotedLines = truncated
    .split(/\r?\n/)
    .map((line) => `> ${line}`)
    .join("\n");
  const quoteBlock = `> 引用：\n${quotedLines}`;
  return userContent ? `${quoteBlock}\n\n${userContent}` : quoteBlock;
}

export function toWorkspaceSandboxPath(workspacePath: string): string {
  const normalized = workspacePath.replace(/\\/g, "/");
  if (normalized.startsWith("/workspace/")) return normalized;
  if (normalized.startsWith("/")) return `/workspace${normalized}`;
  return `/workspace/${normalized}`;
}

export function buildWorkspaceFileManifest(
  files: ReadonlyArray<{ originalName: string; workspacePath: string }>,
): string {
  if (files.length === 0) return "";
  const lines = files.map(
    (f) => `- ${f.originalName} → ${toWorkspaceSandboxPath(f.workspacePath)}`,
  );
  return `\n\n已上传工作区文件（可使用 Python 读取）：\n${lines.join("\n")}`;
}

function mergeToolEventRichDetails(
  prevEvents: readonly ToolEvent[] | undefined,
  serverEvents: readonly ToolEvent[] | undefined,
): ToolEvent[] | undefined {
  const prevList = prevEvents ?? [];
  const serverList = serverEvents ?? [];
  if (serverList.length === 0) {
    return prevList.length > 0 ? mergeAndSortToolEvents([...prevList]) : undefined;
  }
  if (prevList.length === 0) {
    return mergeAndSortToolEvents([...serverList]);
  }

  // ADR-0044：操作身份以事件 id 为准，callId 只用于寻找父候选。
  // 不同 id 即使共享 callId 也绝不合并且联，id 缺失的旧残片才按位置退到 callId。
  const prevByKey = new Map<string, ToolEvent>();
  prevList.forEach((event, index) => {
    prevByKey.set(buildEventKey(event, index), event);
  });

  const merged = serverList.map((serverEv, index) => {
    const prevEv = prevByKey.get(buildEventKey(serverEv, index));
    if (!prevEv) return serverEv;

    const mergedDetails =
      prevEv.details || serverEv.details
        ? {
            ...(prevEv.details ?? {}),
            ...(serverEv.details ?? {}),
          }
        : undefined;

    return {
      ...prevEv,
      ...serverEv,
      hits:
        Array.isArray(serverEv.hits) && serverEv.hits.length > 0
          ? serverEv.hits
          : prevEv.hits,
      argumentsText: serverEv.argumentsText ?? prevEv.argumentsText,
      argumentsPatch: serverEv.argumentsPatch ?? prevEv.argumentsPatch,
      resultText: serverEv.resultText ?? prevEv.resultText,
      resultJson: serverEv.resultJson !== undefined ? serverEv.resultJson : prevEv.resultJson,
      summary: serverEv.summary ?? prevEv.summary,
      details: mergedDetails,
    };
  });

  return mergeAndSortToolEvents(merged);
}

/**
 * 合并服务端刷新消息与本地流式缓存，防止列表投影裁剪掉 CoT 推理、工具详情（hits/code/stdout）
 * 或更换掉 FlatList 的 stableKey。
 */
export function mergeRefreshedMessages(
  prevMessages: readonly ChatMessage[],
  serverMessages: readonly ChatMessage[],
): ChatMessage[] {
  const byNumericId = new Map<number, ChatMessage>();
  const byClientId = new Map<string, ChatMessage>();
  const byStringId = new Map<string, ChatMessage>();

  for (const prev of prevMessages) {
    if (typeof prev.id === "number") byNumericId.set(prev.id, prev);
    else byStringId.set(String(prev.id), prev);
    if (prev.clientMessageId) byClientId.set(prev.clientMessageId, prev);
  }

  return serverMessages.map((rawServer) => {
    const server = normalizeMessage(rawServer);
    const prev =
      (typeof server.id === "number" ? byNumericId.get(server.id) : byStringId.get(String(server.id))) ??
      (server.clientMessageId ? byClientId.get(server.clientMessageId) : undefined);

    if (!prev) return server;

    const preserveLocalStreamingContent =
      server.streamStatus === "streaming" &&
      prev.content.length > server.content.length &&
      prev.content.startsWith(server.content);

    const reasoning =
      typeof server.reasoning === "string" && server.reasoning.trim().length > 0
        ? server.reasoning
        : prev.reasoning;

    return {
      ...server,
      stableKey: prev.stableKey ?? server.stableKey,
      streamedLocally: prev.streamedLocally,
      content: preserveLocalStreamingContent ? prev.content : server.content,
      reasoning,
      reasoningDurationSeconds:
        server.reasoningDurationSeconds ?? prev.reasoningDurationSeconds ?? null,
      toolEvents: mergeToolEventRichDetails(prev.toolEvents, server.toolEvents),
      artifacts:
        Array.isArray(server.artifacts) && server.artifacts.length > 0
          ? server.artifacts
          : prev.artifacts,
      metrics: server.metrics ?? prev.metrics,
      usage: server.usage ?? prev.usage,
      generatedImages:
        Array.isArray(server.generatedImages) && server.generatedImages.length > 0
          ? server.generatedImages
          : prev.generatedImages,
    };
  });
}

/** 将更早分页的历史消息前置合并到当前列表，按 id / clientMessageId 去重。 */
export function mergePagedOlderMessages(
  olderMessages: readonly ChatMessage[],
  currentMessages: readonly ChatMessage[],
): ChatMessage[] {
  const seenIds = new Set<string>();
  const result: ChatMessage[] = [];

  for (const raw of olderMessages) {
    const msg = normalizeMessage(raw);
    const key = String(msg.id);
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    result.push(msg);
  }

  for (const msg of currentMessages) {
    const key = String(msg.id);
    if (seenIds.has(key)) continue;
    seenIds.add(key);
    result.push(msg);
  }

  return result;
}

/**
 * 会话有效思考强度：`null` 是显式清除（unset），只有缺省字段才回退系统默认。
 * 「最近一次显式选择」只用于新会话，不覆盖已有会话，与 Web use-composer-feature-flags 一致。
 */
export function resolveSessionReasoningEffort(
  sessionEffort: ReasoningEffort | null | undefined,
  systemEffort?: ReasoningEffort | null,
): ReasoningEffort {
  if (sessionEffort === null) return "unset";
  if (sessionEffort) return sessionEffort;
  return systemEffort ?? "unset";
}

export type CotDetailRequests = Readonly<Partial<Record<number, "loading" | "loaded" | "failed">>>;

export function canHydrateMessageDetail(
  requests: CotDetailRequests,
  messageId: number | string,
): messageId is number {
  return (
    typeof messageId === "number" &&
    Number.isInteger(messageId) &&
    messageId > 0 &&
    requests[messageId] === undefined
  );
}

export function resetFailedCotDetailRequests(requests: CotDetailRequests): CotDetailRequests {
  return Object.fromEntries(Object.entries(requests).filter(([, status]) => status !== "failed"));
}

/**
 * 联网搜索范围：显式保存过的范围优先，其次系统设置；能力不可用或非 metaso 引擎固定 webpage。
 * 与 Web use-composer-feature-flags 的 stored || fromSetting || 'webpage' 一致。
 */
export const NON_METASO_WEB_SEARCH_SCOPES = ["webpage", "image"] as const;

export function resolveWebSearchScope(params: {
  storedScope?: string | null;
  systemScope?: string | null;
  canUseWebSearch: boolean;
  isMetasoEngine: boolean;
}): string {
  if (!params.canUseWebSearch) return "webpage";
  const allowed: readonly string[] = params.isMetasoEngine
    ? WEB_SEARCH_SCOPE_IDS
    : NON_METASO_WEB_SEARCH_SCOPES;
  const stored = params.storedScope?.trim();
  if (stored && allowed.includes(stored)) return stored;
  const system = params.systemScope?.trim();
  if (system && allowed.includes(system)) return system;
  return "webpage";
}

/**
 * 刷新最新一页时保留用户此前分页加载的更早消息。
 * 只保留严格早于服务端最新窗口首条的本地消息：窗口内被删除的旧回复（例如重新生成后替换）
 * 不会因为“不在最新页”而被复活。返回更新后的最早页游标，供「加载更早消息」继续可用。
 */
export function mergeRefreshedWindow(
  prevMessages: readonly ChatMessage[],
  refreshedMessages: readonly ChatMessage[],
  refreshedPage?: number | null,
  oldestLoadedPage?: number | null,
): { messages: ChatMessage[]; oldestLoadedPage: number } {
  const refreshedIds = new Set(refreshedMessages.map((message) => String(message.id)));
  const refreshedTimes = refreshedMessages
    .map((message) => Date.parse(message.createdAt))
    .filter((time) => Number.isFinite(time));
  const windowStart = refreshedTimes.length > 0 ? Math.min(...refreshedTimes) : Number.NaN;
  const canKeepOlder =
    typeof refreshedPage === "number" &&
    typeof oldestLoadedPage === "number" &&
    oldestLoadedPage < refreshedPage &&
    Number.isFinite(windowStart);

  const older = canKeepOlder
    ? prevMessages.filter((message) => {
        if (refreshedIds.has(String(message.id))) return false;
        const created = Date.parse(message.createdAt);
        return Number.isFinite(created) && created < windowStart;
      })
    : [];

  return {
    messages: older.length > 0 ? [...older, ...refreshedMessages] : [...refreshedMessages],
    oldestLoadedPage:
      older.length > 0 && typeof oldestLoadedPage === "number"
        ? oldestLoadedPage
        : refreshedPage ?? 1,
  };
}

export function buildComposerSkillsPayload(params: {
  webSearchEnabled: boolean;
  canUseWebSearch: boolean;
  pythonToolEnabled: boolean;
  canUsePythonTool: boolean;
  deepResearchEnabled: boolean;
  hasWorkspaceFiles: boolean;
  isMetasoEngine: boolean;
  webSearchScope: string;
  systemSettings?: MobileSystemSettings | null;
  skills: readonly SkillOptionItem[];
  enabledSkillIds: readonly number[];
}): StreamMessagePayload["skills"] {
  const builtin: string[] = [];
  const overrides: Record<string, Record<string, unknown>> = {};

  if (params.deepResearchEnabled) {
    builtin.push("deep-research");
  }

  if (params.webSearchEnabled && params.canUseWebSearch) {
    builtin.push("web-search", "url-reader");
    const webSearchOverride: Record<string, unknown> = {};
    const resolvedScope = resolveWebSearchScope({
      storedScope: params.webSearchScope,
      canUseWebSearch: params.canUseWebSearch,
      isMetasoEngine: params.isMetasoEngine,
    });
    webSearchOverride.scope = resolvedScope;
    if (params.systemSettings?.webSearchIncludeSummary) {
      webSearchOverride.includeSummary = true;
    }
    if (params.systemSettings?.webSearchIncludeRaw) {
      webSearchOverride.includeRawContent = true;
    }
    if (Object.keys(webSearchOverride).length > 0) {
      overrides["web-search"] = webSearchOverride;
    }
  }

  if ((params.pythonToolEnabled || params.hasWorkspaceFiles) && params.canUsePythonTool) {
    builtin.push("python-runner");
  }

  const enabled = params.skills
    .filter((s) => params.enabledSkillIds.includes(s.id))
    .map((s) => {
      const versionId = resolveSkillBindingVersion(s);
      return versionId != null ? { skillId: s.id, versionId } : null;
    })
    .filter((item): item is { skillId: number; versionId: number } => item !== null);

  if (builtin.length === 0 && enabled.length === 0) {
    return undefined;
  }

  return {
    ...(builtin.length > 0 ? { builtin: Array.from(new Set(builtin)) } : {}),
    ...(enabled.length > 0 ? { enabled } : {}),
    ...(Object.keys(overrides).length > 0 ? { overrides } : {}),
  };
}
