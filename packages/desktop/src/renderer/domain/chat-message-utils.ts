import type { GeneratedImage } from "@aichat/shared/chat-stream-contract";
import { WEB_SEARCH_SCOPE_IDS } from "@aichat/shared/web-search-contract";
import {
  appendContentText,
  appendReasoningText,
  contentToText,
  shouldAppendReasoningDelta,
  upsertToolEventFromChunk,
} from "@aichat/shared/stream-message-reducer";
import { buildEventKey, mergeAndSortToolEvents, type ToolEvent } from "@aichat/shared/tool-events";
import type {
  ChatMessage,
  ChatStreamChunk,
  DesktopSystemSettings,
  ReasoningEffort,
  SkillOptionItem,
  StreamMessagePayload,
} from "../../shared/types";

export { contentToText };

export function resolveSkillBindingVersion(
  skill: Pick<SkillOptionItem, "sessionBinding" | "defaultVersion">,
): number | null {
  const versionId = skill.sessionBinding?.versionId ?? skill.defaultVersion?.id;
  return typeof versionId === "number" && Number.isInteger(versionId) && versionId > 0
    ? versionId
    : null;
}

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

export function appendAssistantContent(
  messages: ChatMessage[],
  targetId: number | string,
  delta: string,
): ChatMessage[] {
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
): ChatMessage[] {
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
): ChatMessage[] {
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

export function findReplyTargetUserId(
  messages: readonly ChatMessage[],
  assistantId: number | string,
  declaredParentMessageId?: number | null,
): number | null {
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
): ChatMessage[] {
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

export function isDefaultSessionTitle(title?: string | null): boolean {
  const trimmed = typeof title === "string" ? title.trim() : "";
  return !trimmed || trimmed === "新的对话" || trimmed === "New Chat";
}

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
  systemSettings?: DesktopSystemSettings | null;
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
