import {
  ArrowDown,
  ChevronDown,
  CloudOff,
  History,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PickedFile } from "../../shared/ipc-contract";
import type {
  ChatMessage,
  ChatSession,
  DesktopPreferences,
  DesktopSystemSettings,
  KnowledgeBaseItem,
  McpSessionTool,
  ModelItem,
  PendingImageAttachment,
  ReasoningEffort,
  ResearchPlanDecision,
  SessionDocumentItem,
  SkillOptionItem,
} from "../../shared/types";
import { DesktopApiError, type DesktopApiClient, type UploadFileInput } from "../api/desktop-api-client";
import { formatAssistantName } from "../domain/branding";
import {
  appendAssistantContent,
  appendAssistantGeneratedImages,
  appendAssistantReasoning,
  appendAssistantToolCall,
  buildComposerSkillsPayload,
  buildWorkspaceFileManifest,
  canHydrateMessageDetail,
  deriveSessionTitle,
  findReplyTargetUserId,
  formatQuotedReplyContent,
  isDefaultSessionTitle,
  mergePagedOlderMessages,
  mergeRefreshedMessages,
  mergeRefreshedWindow,
  normalizeMessage,
  resetFailedCotDetailRequests,
  resolveSessionReasoningEffort,
  resolveSkillBindingVersion,
  resolveWebSearchScope,
  type CotDetailRequests,
} from "../domain/chat-message-utils";
import { ChatStreamCoordinator } from "../domain/chat-stream-coordinator";
import {
  mergePendingImages,
  pickedFileToImageAsset,
  toPendingImageAttachments,
} from "../domain/image-attachment";
import { ChatComposer } from "./ChatComposer";
import { ImageLightbox } from "./ImageLightbox";
import { MessageItem } from "./MessageItem";
import { formatReasoningEffortLabel, ModelPickerModal } from "./ModelPickerModal";
import { SessionExtensionsModal } from "./SessionExtensionsModal";
import { Button, IconButton } from "./common/Primitives";
import {
  browserFileToImageAsset,
  browserFileToUploadInput,
} from "./common/attachment-helpers";

type StreamState = {
  assistantId: number | string;
  clientMessageId: string;
  messageId: number | null;
  generation: number;
  sessionId: number;
};

type ErrorKind = "load" | "action";
type StreamOutcome = "completed" | "failed" | "cancelled" | "busy";

type ExecuteStreamOptions = {
  content: string;
  images: PendingImageAttachment[];
  replyToId?: number;
  restoreDraftOnError: boolean;
  restoreInput?: string;
  restoreReplyTo?: ChatMessage | null;
  appendUserMessage?: boolean;
  displayContent?: string;
  autoTitleSeed?: string;
  onStreamCompleted?: () => Promise<void>;
};

const MESSAGE_PAGE_SIZE = 50;
const IMAGE_ONLY_FALLBACK_PROMPT = "请查看这些图片";
const FILE_ONLY_FALLBACK_PROMPT = "请分析工作区中的文件";

function pickedFileToUploadInput(file: PickedFile): UploadFileInput {
  return {
    name: file.name,
    mimeType: file.mimeType,
    filePath: file.filePath,
    base64: file.base64,
  };
}

function createClientMessageId(): string {
  return `desktop-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function ChatView({
  apiClient,
  session,
  models,
  preferences,
  systemSettings = null,
  isAdmin = false,
  clearSignal = 0,
  refreshSignal = 0,
  brandName = null,
  onNewChat,
  onSelectModel,
  onSessionUpdated,
  onUpdatePreferences,
  onStreamingChange,
}: {
  apiClient: DesktopApiClient;
  session: ChatSession;
  models: ModelItem[];
  preferences: DesktopPreferences;
  systemSettings?: DesktopSystemSettings | null;
  isAdmin?: boolean;
  clearSignal?: number;
  refreshSignal?: number;
  brandName?: string | null;
  onNewChat: () => void;
  onSelectModel: (model: ModelItem) => Promise<void> | void;
  onSessionUpdated: (session: Partial<ChatSession> & { id: number }) => void;
  onUpdatePreferences?: (patch: Partial<DesktopPreferences>) => void;
  onStreamingChange?: (sessionId: number, streaming: boolean) => void;
}) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const chatRootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const viewport = viewportRef.current;
    const root = chatRootRef.current;
    if (!viewport || !root || typeof ResizeObserver === "undefined") return;
    // Match the native scrollbar gutter without clipping menus anchored to the composer.
    const syncScrollbarWidth = () => {
      root.style.setProperty("--chat-scrollbar-width", `${viewport.offsetWidth - viewport.clientWidth}px`);
    };
    syncScrollbarWidth();
    const observer = new ResizeObserver(syncScrollbarWidth);
    observer.observe(viewport);
    return () => observer.disconnect();
  }, []);
  const coordinatorRef = useRef(new ChatStreamCoordinator());
  const abortRef = useRef<AbortController | null>(null);
  const streamRef = useRef<StreamState | null>(null);
  const messageRequestRef = useRef(0);
  const extensionsRequestRef = useRef(0);
  const updatingSkillIdsRef = useRef(new Set<number>());
  const shouldFollowStreamRef = useRef(true);
  const prevClearSignalRef = useRef(clearSignal);
  const prevRefreshSignalRef = useRef(refreshSignal);
  const sessionTitleRef = useRef(session.title);
  sessionTitleRef.current = session.title;
  const messagesRef = useRef<ChatMessage[]>([]);
  const oldestLoadedPageRef = useRef<number | null>(null);
  const detailRequestsRef = useRef<CotDetailRequests>({});
  const desktopNotificationsRef = useRef(preferences.desktopNotifications);
  desktopNotificationsRef.current = preferences.desktopNotifications;
  const brandNameRef = useRef(brandName);
  brandNameRef.current = brandName;

  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [oldestLoadedPage, setOldestLoadedPage] = useState<number | null>(null);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingAssistantId, setStreamingAssistantId] = useState<number | string | null>(null);
  const [detailRequests, setDetailRequests] = useState<CotDetailRequests>({});
  const updateDetailRequests = useCallback(
    (update: (current: CotDetailRequests) => CotDetailRequests) => {
      const next = update(detailRequestsRef.current);
      detailRequestsRef.current = next;
      setDetailRequests(next);
    },
    [],
  );
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<ErrorKind | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);

  const [reasoningEnabled, setReasoningEnabled] = useState(
    session.reasoningEnabled ??
      systemSettings?.reasoningEnabled ??
      preferences.defaultReasoningEnabled,
  );
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() =>
    resolveSessionReasoningEffort(session.reasoningEffort, systemSettings?.openaiReasoningEffort),
  );
  const [webSearchEnabled, setWebSearchEnabled] = useState(preferences.defaultWebSearchEnabled);
  const [pythonToolEnabled, setPythonToolEnabled] = useState(preferences.defaultPythonToolEnabled);
  const [deepResearchEnabled, setDeepResearchEnabled] = useState(
    preferences.defaultDeepResearchEnabled,
  );
  const [webSearchScope, setWebSearchScope] = useState(
    preferences.webSearchScope || systemSettings?.webSearchScope || "webpage",
  );
  messagesRef.current = messages;
  oldestLoadedPageRef.current = oldestLoadedPage;

  const [traceEnabled, setTraceEnabled] = useState(
    Boolean(isAdmin && systemSettings?.taskTraceEnabled && systemSettings?.taskTraceDefaultOn),
  );

  const [pendingImages, setPendingImages] = useState<PendingImageAttachment[]>([]);
  const [sessionDocuments, setSessionDocuments] = useState<SessionDocumentItem[]>([]);
  const [isUploadingDoc, setIsUploadingDoc] = useState(false);
  const [replyToMessage, setReplyToMessage] = useState<ChatMessage | null>(null);
  const [previewImageUri, setPreviewImageUri] = useState<string | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);
  const [extensionsOpen, setExtensionsOpen] = useState(false);

  const [knowledgeBases, setKnowledgeBases] = useState<KnowledgeBaseItem[]>([]);
  const [selectedKbIds, setSelectedKbIds] = useState<number[]>(
    Array.isArray(session.knowledgeBaseIds) ? session.knowledgeBaseIds : [],
  );
  const [skills, setSkills] = useState<SkillOptionItem[]>([]);
  const [enabledSkillIds, setEnabledSkillIds] = useState<number[]>([]);
  const [mcpTools, setMcpTools] = useState<McpSessionTool[]>([]);

  const knowledgeBaseKey = Array.isArray(session.knowledgeBaseIds)
    ? session.knowledgeBaseIds.join(",")
    : "";

  const activeModel = useMemo(() => {
    if (session.connectionId != null && session.modelRawId) {
      const exact = models.find(
        (m) => m.connectionId === session.connectionId && m.rawId === session.modelRawId,
      );
      if (exact) return exact;
    }
    return (
      models.find((m) => m.rawId === session.modelRawId || m.id === session.modelRawId) ?? null
    );
  }, [models, session.connectionId, session.modelRawId]);

  const isVisionEnabled = useMemo(() => {
    const cap = activeModel?.capabilities?.vision;
    return typeof cap === "boolean" ? cap : true;
  }, [activeModel]);

  const canUseWebSearch = Boolean(
    systemSettings?.webSearchAgentEnable && systemSettings?.webSearchHasApiKey,
  );
  const webSearchDisabledNote = useMemo(() => {
    if (!systemSettings) return "无法读取服务器工具设置";
    if (!systemSettings.webSearchAgentEnable) return "管理员未启用联网搜索";
    if (!systemSettings.webSearchHasApiKey) return "尚未配置搜索 API Key";
    return undefined;
  }, [systemSettings]);

  const canUsePythonTool = Boolean(systemSettings?.pythonToolEnable);
  const pythonToolDisabledNote = !systemSettings
    ? "无法读取服务器工具设置"
    : !systemSettings.pythonToolEnable
      ? "管理员未开启 Python 工具"
      : undefined;

  const isMetasoEngine = Boolean(
    systemSettings?.webSearchEnabledEngines?.includes("metaso") &&
      systemSettings?.webSearchHasApiKeyMetaso,
  );
  const showWebSearchScope = canUseWebSearch;
  const availableWebSearchScopes = isMetasoEngine
    ? (["webpage", "document", "paper", "scholar", "image", "video", "podcast"] as const)
    : (["webpage", "image"] as const);
  const canUseTrace = Boolean(isAdmin && systemSettings?.taskTraceEnabled);

  useEffect(() => {
    setReasoningEnabled(
      session.reasoningEnabled ??
        systemSettings?.reasoningEnabled ??
        preferences.defaultReasoningEnabled,
    );
    setReasoningEffort(
      resolveSessionReasoningEffort(session.reasoningEffort, systemSettings?.openaiReasoningEffort),
    );
  }, [
    preferences.defaultReasoningEnabled,
    session.id,
    session.reasoningEffort,
    session.reasoningEnabled,
    systemSettings?.openaiReasoningEffort,
    systemSettings?.reasoningEnabled,
  ]);

  useEffect(() => {
    setSelectedKbIds(Array.isArray(session.knowledgeBaseIds) ? session.knowledgeBaseIds : []);
  }, [knowledgeBaseKey, session.id]);

  useEffect(() => {
    if (!canUseTrace) {
      setTraceEnabled(false);
    } else if (systemSettings?.taskTraceDefaultOn) {
      setTraceEnabled(true);
    }
  }, [canUseTrace, systemSettings?.taskTraceDefaultOn]);

  useEffect(() => {
    if (!canUseWebSearch && webSearchEnabled) {
      setWebSearchEnabled(false);
    }
  }, [canUseWebSearch, webSearchEnabled]);

  useEffect(() => {
    if (!canUsePythonTool && pythonToolEnabled) {
      setPythonToolEnabled(false);
    }
  }, [canUsePythonTool, pythonToolEnabled]);

  useEffect(() => {
    const next = resolveWebSearchScope({
      storedScope: preferences.webSearchScope,
      systemScope: systemSettings?.webSearchScope,
      canUseWebSearch,
      isMetasoEngine,
    });
    setWebSearchScope((prev) => (prev === next ? prev : next));
  }, [
    canUseWebSearch,
    isMetasoEngine,
    preferences.webSearchScope,
    systemSettings?.webSearchScope,
  ]);

  useEffect(() => {
    onStreamingChange?.(session.id, isStreaming);
  }, [isStreaming, onStreamingChange, session.id]);

  useEffect(() => {
    return () => {
      onStreamingChange?.(session.id, false);
    };
  }, [onStreamingChange, session.id]);

  useEffect(() => {
    if (prevClearSignalRef.current === clearSignal) return;
    prevClearSignalRef.current = clearSignal;
    setMessages([]);
    setOldestLoadedPage(1);
    setReplyToMessage(null);
    setErrorMessage(null);
    setErrorKind(null);
    setNoticeMessage("已清空当前会话历史消息。");
  }, [clearSignal]);

  // 卸载（切换会话、打开设置、退出登录、切换服务端）只取消本地 AbortSignal：
  // 按 ADR 0052 / F8，服务端 Agent 运行只能由显式「停止生成」中止（handleStop → cancelStream），
  // 视图中断等价于断线——运行继续并持久化，重新进入会话时由 loadMessages 同步。
  // 已知限制：桌面端没有 SSE 再订阅，重新进入仍在生成的会话时只能看到已持久化片段，
  // 需要手动刷新或等运行结束后重新加载。
  useEffect(() => {
    return () => {
      coordinatorRef.current.cancelActive();
      abortRef.current?.abort();
      abortRef.current = null;
      streamRef.current = null;
    };
  }, []);

  const showError = useCallback((message: string, kind: ErrorKind = "action") => {
    setErrorMessage(message);
    setErrorKind(kind);
  }, []);

  const dismissError = useCallback(() => {
    setErrorMessage(null);
    setErrorKind(null);
  }, []);

  const scrollToBottom = useCallback((smooth = true) => {
    const el = viewportRef.current;
    shouldFollowStreamRef.current = true;
    setShowScrollToBottom(false);
    if (!el) return;
    if (typeof el.scrollTo === "function") {
      el.scrollTo({
        top: el.scrollHeight,
        behavior: smooth ? "smooth" : "auto",
      });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  useEffect(() => {
    if (shouldFollowStreamRef.current && messages.length > 0) {
      scrollToBottom(false);
    }
  }, [messages, scrollToBottom]);

  const loadMessages = useCallback(
    async (
      mode: "initial" | "refresh" = "refresh",
    ): Promise<{ total?: number; messages: ChatMessage[] } | null> => {
      const requestId = ++messageRequestRef.current;
      if (mode === "initial") {
        setIsLoading(true);
      } else {
        setIsRefreshing(true);
      }
      setErrorMessage(null);
      setErrorKind(null);

      try {
        const payload = await apiClient.getMessages(session.id, MESSAGE_PAGE_SIZE, "latest");
        if (messageRequestRef.current !== requestId) return null;
        const normalized = (payload.messages ?? []).map(normalizeMessage).filter(Boolean);
        updateDetailRequests(resetFailedCotDetailRequests);
        if (mode === "initial") {
          setMessages(normalized);
          setOldestLoadedPage(payload.pagination?.page ?? 1);
          return { total: payload.pagination?.total, messages: normalized };
        }
        const snapshot = messagesRef.current;
        const previousOldestPage = oldestLoadedPageRef.current;
        const mergeWindow = (current: ChatMessage[]) =>
          mergeRefreshedWindow(
            current,
            mergeRefreshedMessages(current, normalized),
            payload.pagination?.page,
            previousOldestPage,
          );
        const windowState = mergeWindow(snapshot);
        setMessages((current) =>
          current === snapshot ? windowState.messages : mergeWindow(current).messages,
        );
        setOldestLoadedPage(windowState.oldestLoadedPage);
        return { total: payload.pagination?.total, messages: windowState.messages };
      } catch (error) {
        if (messageRequestRef.current !== requestId) return null;
        showError(error instanceof Error ? error.message : "加载消息失败，请重试。", "load");
        return null;
      } finally {
        if (messageRequestRef.current === requestId) {
          setIsLoading(false);
          setIsRefreshing(false);
        }
      }
    },
    [apiClient, session.id, showError, updateDetailRequests],
  );

  useEffect(() => {
    if (prevRefreshSignalRef.current === refreshSignal) return;
    prevRefreshSignalRef.current = refreshSignal;
    if (!isStreaming) {
      void loadMessages("refresh");
    }
  }, [isStreaming, loadMessages, refreshSignal]);

  const refreshSessionSummary = useCallback(async () => {
    const refreshed = await loadMessages("refresh");
    if (!refreshed) return;
    const totalCount =
      typeof refreshed.total === "number" ? refreshed.total : refreshed.messages.length;
    const lastMsg = refreshed.messages[refreshed.messages.length - 1];
    onSessionUpdated({
      id: session.id,
      _count: { messages: totalCount },
      lastMessagePreview: lastMsg?.content?.slice(0, 240) ?? null,
      lastMessageAt: lastMsg?.createdAt ?? new Date().toISOString(),
    });
  }, [loadMessages, onSessionUpdated, session.id]);

  const hasOlderMessages = typeof oldestLoadedPage === "number" && oldestLoadedPage > 1;

  const handleLoadOlderMessages = useCallback(async () => {
    if (
      !hasOlderMessages ||
      isLoadingOlder ||
      isLoading ||
      isStreaming ||
      oldestLoadedPage == null
    ) {
      return;
    }
    const targetPage = oldestLoadedPage - 1;
    setIsLoadingOlder(true);
    try {
      const payload = await apiClient.getMessages(session.id, MESSAGE_PAGE_SIZE, targetPage);
      setMessages((prev) => mergePagedOlderMessages(payload.messages ?? [], prev));
      setOldestLoadedPage(payload.pagination?.page ?? targetPage);
    } catch (error) {
      showError(error instanceof Error ? error.message : "加载更早消息失败，请重试。");
    } finally {
      setIsLoadingOlder(false);
    }
  }, [
    apiClient,
    hasOlderMessages,
    isLoading,
    isLoadingOlder,
    isStreaming,
    oldestLoadedPage,
    session.id,
    showError,
  ]);

  const loadExtensions = useCallback(async () => {
    const requestId = ++extensionsRequestRef.current;
    const [docsRes, kbRes, skillRes, mcpRes] = await Promise.allSettled([
      apiClient.getSessionDocuments(session.id),
      apiClient.getKnowledgeBases(),
      apiClient.getSessionSkillOptions(session.id),
      apiClient.getSessionMcpTools(session.id),
    ]);
    if (extensionsRequestRef.current !== requestId) return;
    if (docsRes.status === "fulfilled") {
      setSessionDocuments((prev) => {
        const workspaceDocs = prev.filter((item) => item.source === "workspace");
        const ragDocs = docsRes.value.map((item) => ({ ...item, source: "rag" as const }));
        return [...ragDocs, ...workspaceDocs];
      });
    }
    if (kbRes.status === "fulfilled") {
      setKnowledgeBases(kbRes.value);
    }
    if (skillRes.status === "fulfilled") {
      setSkills(skillRes.value);
      setEnabledSkillIds(
        skillRes.value.filter((item) => item.sessionBinding?.enabled).map((item) => item.id),
      );
    }
    if (mcpRes.status === "fulfilled") {
      setMcpTools(mcpRes.value);
    }
  }, [apiClient, session.id]);

  useEffect(() => {
    void loadMessages("initial");
    void loadExtensions();
  }, [loadExtensions, loadMessages]);

  const triggerAutoTitle = useCallback(
    async (seedText: string) => {
      const trimmed = seedText.trim();
      if (!trimmed) return;

      const applyFallback = () => {
        const fallback = deriveSessionTitle(trimmed);
        if (!fallback) return;
        onSessionUpdated({ id: session.id, title: fallback });
        void apiClient.updateSession(session.id, { title: fallback }).catch(() => {});
      };

      if (systemSettings?.titleSummaryEnabled) {
        try {
          const result = await apiClient.summarizeSessionTitle(
            session.id,
            trimmed.slice(0, 5000),
          );
          if (result?.title?.trim()) {
            onSessionUpdated({ id: session.id, title: result.title.trim() });
            return;
          }
        } catch {
          // fallback below
        }
      }
      applyFallback();
    },
    [apiClient, onSessionUpdated, session.id, systemSettings?.titleSummaryEnabled],
  );

  const markAssistantById = useCallback(
    (targetId: number | string, status: string, streamError?: string) => {
      setMessages((current) =>
        current.map((message) =>
          message.id === targetId && message.streamStatus === "streaming"
            ? { ...message, streamStatus: status, streamError }
            : message,
        ),
      );
    },
    [],
  );

  const markActiveAssistant = useCallback(
    (generation: number, status: string, streamError?: string) => {
      if (!coordinatorRef.current.isCurrent(generation)) return;
      const targetId = streamRef.current?.assistantId;
      if (targetId == null) return;
      markAssistantById(targetId, status, streamError);
    },
    [markAssistantById],
  );

  const executeStream = useCallback(
    async (options: ExecuteStreamOptions): Promise<StreamOutcome> => {
      const {
        content,
        images,
        replyToId,
        restoreDraftOnError,
        appendUserMessage = true,
      } = options;
      const generation = coordinatorRef.current.begin(session.id);
      if (generation == null) return "busy";

      const autoTitleSeed = (options.autoTitleSeed ?? content).trim();
      const shouldAutoTitle =
        appendUserMessage &&
        Boolean(autoTitleSeed) &&
        isDefaultSessionTitle(sessionTitleRef.current) &&
        messagesRef.current.filter((m) => m.role === "user").length === 0;

      const clientMessageId = createClientMessageId();
      const now = new Date().toISOString();
      const userMessage: ChatMessage | null = appendUserMessage
        ? {
            id: `local-user-${clientMessageId}`,
            stableKey: `local-user-${clientMessageId}`,
            sessionId: session.id,
            role: "user",
            content: options.displayContent ?? content,
            clientMessageId,
            images: images.map((img) => `data:${img.mime};base64,${img.data}`),
            replyToMessageId: replyToId ?? null,
            createdAt: now,
          }
        : null;
      const assistantId = `local-assistant-${clientMessageId}`;
      const assistantMessage: ChatMessage = {
        id: assistantId,
        stableKey: `local-assistant-${clientMessageId}`,
        streamedLocally: true,
        sessionId: session.id,
        role: "assistant",
        content: "",
        clientMessageId: null,
        streamStatus: "streaming",
        createdAt: now,
      };

      const controller = new AbortController();
      abortRef.current = controller;
      streamRef.current = {
        assistantId,
        clientMessageId,
        messageId: null,
        generation,
        sessionId: session.id,
      };
      setStreamingAssistantId(assistantId);
      let streamStarted = false;
      let latestAssistantText = "";
      shouldFollowStreamRef.current = true;

      if (restoreDraftOnError) {
        setInput("");
        setPendingImages([]);
        setReplyToMessage(null);
      }
      dismissError();
      setNoticeMessage(null);
      setIsStreaming(true);
      setMessages((current) => [
        ...current,
        ...(userMessage ? [userMessage] : []),
        assistantMessage,
      ]);

      if (shouldAutoTitle) {
        void triggerAutoTitle(autoTitleSeed);
      }

      const hasWorkspaceFiles = sessionDocuments.some(
        (doc) => doc.source === "workspace" && Boolean(doc.workspacePath),
      );
      const skillsPayload = buildComposerSkillsPayload({
        webSearchEnabled,
        canUseWebSearch,
        pythonToolEnabled,
        canUsePythonTool,
        deepResearchEnabled,
        hasWorkspaceFiles,
        isMetasoEngine,
        webSearchScope,
        systemSettings,
        skills,
        enabledSkillIds,
      });

      try {
        for await (const chunk of apiClient.streamMessage({
          body: {
            sessionId: session.id,
            content: content || undefined,
            clientMessageId,
            replyToMessageId: replyToId,
            images:
              images.length > 0
                ? images.map((img) => ({ data: img.data, mime: img.mime }))
                : undefined,
            reasoningEnabled,
            reasoningEffort: reasoningEffort !== "unset" ? reasoningEffort : undefined,
            saveReasoning: reasoningEnabled ? true : undefined,
            traceEnabled: canUseTrace ? traceEnabled : undefined,
            skills: skillsPayload,
            knowledgeBaseIds: selectedKbIds.length > 0 ? selectedKbIds : undefined,
          },
          signal: controller.signal,
        })) {
          if (!coordinatorRef.current.isCurrent(generation)) {
            return "cancelled";
          }

          if (chunk.type === "start") {
            streamStarted = true;
            const prevId: number | string = streamRef.current?.assistantId ?? assistantId;
            const nextId: number | string = chunk.assistantMessageId ?? prevId;
            streamRef.current = {
              assistantId: nextId,
              clientMessageId,
              messageId: chunk.assistantMessageId ?? null,
              generation,
              sessionId: session.id,
            };
            setStreamingAssistantId(nextId);
            setMessages((current) =>
              current.map((message) => {
                if (message.id === prevId || message.id === assistantId) {
                  return {
                    ...message,
                    id: nextId,
                    clientMessageId: chunk.assistantClientMessageId ?? message.clientMessageId,
                    streamStatus: "streaming",
                  };
                }
                if (
                  userMessage &&
                  message.id === userMessage.id &&
                  typeof chunk.messageId === "number"
                ) {
                  return { ...message, id: chunk.messageId };
                }
                return message;
              }),
            );
            continue;
          }

          if (chunk.type === "content" && chunk.content) {
            latestAssistantText += chunk.content;
            const targetId = streamRef.current?.assistantId ?? assistantId;
            setMessages((current) => appendAssistantContent(current, targetId, chunk.content!));
            continue;
          }

          if (chunk.type === "reasoning") {
            const targetId = streamRef.current?.assistantId ?? assistantId;
            if (chunk.content) {
              setMessages((current) =>
                appendAssistantReasoning(current, targetId, chunk.content!, chunk.meta),
              );
            }
            if (typeof chunk.duration === "number" && Number.isFinite(chunk.duration)) {
              setMessages((current) =>
                current.map((message) =>
                  message.id === targetId
                    ? { ...message, reasoningDurationSeconds: chunk.duration }
                    : message,
                ),
              );
            }
            continue;
          }

          if (chunk.type === "tool_call") {
            const targetId = streamRef.current?.assistantId ?? assistantId;
            setMessages((current) => appendAssistantToolCall(current, targetId, chunk, session.id));
            continue;
          }

          if (chunk.type === "image" && chunk.generatedImages) {
            const targetId = streamRef.current?.assistantId ?? assistantId;
            setMessages((current) =>
              appendAssistantGeneratedImages(current, targetId, chunk.generatedImages!),
            );
            continue;
          }

          if (
            chunk.type === "artifact" &&
            Array.isArray(chunk.artifacts) &&
            chunk.artifacts.length > 0
          ) {
            const targetId = streamRef.current?.assistantId ?? assistantId;
            const incoming = chunk.artifacts;
            setMessages((current) =>
              current.map((message) => {
                if (message.id !== targetId) return message;
                const mergedMap = new Map<number, (typeof incoming)[number]>();
                for (const prevArt of message.artifacts ?? []) {
                  if (typeof prevArt?.id === "number") mergedMap.set(prevArt.id, prevArt);
                }
                for (const nextArt of incoming) {
                  if (typeof nextArt?.id === "number") mergedMap.set(nextArt.id, nextArt);
                }
                return {
                  ...message,
                  artifacts: Array.from(mergedMap.values()),
                };
              }),
            );
            continue;
          }

          if (chunk.type === "usage" && chunk.usage) {
            const targetId = streamRef.current?.assistantId ?? assistantId;
            const usage = chunk.usage;
            setMessages((current) =>
              current.map((message) =>
                message.id === targetId
                  ? {
                      ...message,
                      usage,
                      metrics: {
                        ...(message.metrics ?? {}),
                        promptTokens: usage.prompt_tokens ?? message.metrics?.promptTokens ?? null,
                        completionTokens:
                          usage.completion_tokens ?? message.metrics?.completionTokens ?? null,
                        totalTokens: usage.total_tokens ?? message.metrics?.totalTokens ?? null,
                      },
                    }
                  : message,
              ),
            );
            continue;
          }

          if (chunk.type === "complete") {
            if (typeof chunk.content === "string" && chunk.content.length > 0) {
              latestAssistantText = chunk.content;
            }
            const targetId = streamRef.current?.assistantId ?? assistantId;
            const nextStatus =
              chunk.streamStatus === "cancelled" ||
              chunk.streamStatus === "error" ||
              chunk.streamStatus === "done"
                ? chunk.streamStatus
                : "done";
            setMessages((current) =>
              current.map((message) => {
                if (message.id !== targetId) return message;
                const mergedArtifacts =
                  Array.isArray(chunk.artifacts) && chunk.artifacts.length > 0
                    ? chunk.artifacts
                    : message.artifacts;
                return {
                  ...message,
                  content: chunk.content ?? message.content,
                  streamStatus: nextStatus,
                  streamError: chunk.error ?? message.streamError,
                  usage: chunk.usage ?? message.usage,
                  reasoningDurationSeconds:
                    typeof chunk.duration === "number" && Number.isFinite(chunk.duration)
                      ? chunk.duration
                      : message.reasoningDurationSeconds,
                  artifacts: mergedArtifacts,
                  metrics:
                    chunk.metrics || chunk.usage
                      ? {
                          ...(message.metrics ?? {}),
                          firstTokenLatencyMs:
                            chunk.metrics?.firstTokenLatencyMs ??
                            message.metrics?.firstTokenLatencyMs ??
                            null,
                          responseTimeMs:
                            chunk.metrics?.responseTimeMs ??
                            message.metrics?.responseTimeMs ??
                            null,
                          tokensPerSecond:
                            chunk.metrics?.tokensPerSecond ??
                            message.metrics?.tokensPerSecond ??
                            null,
                          promptTokens:
                            chunk.usage?.prompt_tokens ?? message.metrics?.promptTokens ?? null,
                          completionTokens:
                            chunk.usage?.completion_tokens ??
                            message.metrics?.completionTokens ??
                            null,
                          totalTokens:
                            chunk.usage?.total_tokens ?? message.metrics?.totalTokens ?? null,
                        }
                      : message.metrics,
                };
              }),
            );
            continue;
          }

          if (chunk.type === "error") {
            throw new Error(chunk.suggestion ? `${chunk.error} ${chunk.suggestion}` : chunk.error);
          }
        }

        if (!coordinatorRef.current.isCurrent(generation)) {
          return "cancelled";
        }

        const targetId = streamRef.current?.assistantId ?? assistantId;
        setMessages((current) =>
          current.map((message) =>
            message.id === targetId && message.streamStatus === "streaming"
              ? { ...message, streamStatus: "done" }
              : message,
          ),
        );

        if (
          desktopNotificationsRef.current &&
          typeof document !== "undefined" &&
          typeof document.hasFocus === "function" &&
          !document.hasFocus()
        ) {
          const cleanBody = latestAssistantText.replace(/\s+/g, " ").trim();
          const bodyPreview =
            cleanBody.length > 120
              ? `${cleanBody.slice(0, 120)}…`
              : cleanBody || "回复已生成完成。";
          void window.aichatDesktop?.native?.notify?.({
            title: formatAssistantName(brandNameRef.current),
            body: bodyPreview,
          });
        }

        if (options.onStreamCompleted && coordinatorRef.current.isCurrent(generation)) {
          try {
            await options.onStreamCompleted();
          } catch {
            // ignore cleanup errors
          }
        }

        if (coordinatorRef.current.isCurrent(generation)) {
          await refreshSessionSummary();
        }
        return "completed";
      } catch (error) {
        if (!coordinatorRef.current.isCurrent(generation)) {
          return "cancelled";
        }

        if (isAbortError(error)) {
          markActiveAssistant(generation, "cancelled", "已停止生成。");
          return "cancelled";
        }

        const message = error instanceof Error ? error.message : "发送失败，请重试。";
        showError(message);

        if (!streamStarted) {
          setMessages((current) =>
            current.filter((item) => item.id !== assistantId && item.id !== userMessage?.id),
          );
          if (restoreDraftOnError) {
            setInput((current) =>
              current.trim().length === 0 ? options.restoreInput ?? content : current,
            );
            if (images.length > 0) {
              setPendingImages((current) => mergePendingImages(current, images));
            }
            setReplyToMessage((current) => current ?? options.restoreReplyTo ?? null);
          }
          return "failed";
        }

        markActiveAssistant(
          generation,
          "error",
          `${message} 刷新消息可同步服务端已保存内容。`,
        );
        return "failed";
      } finally {
        if (coordinatorRef.current.release(generation)) {
          if (streamRef.current?.generation === generation) {
            streamRef.current = null;
          }
          abortRef.current = null;
          setStreamingAssistantId(null);
          setIsStreaming(false);
        }
      }
    },
    [
      apiClient,
      canUsePythonTool,
      canUseTrace,
      canUseWebSearch,
      deepResearchEnabled,
      dismissError,
      enabledSkillIds,
      isMetasoEngine,
      markActiveAssistant,
      pythonToolEnabled,
      reasoningEffort,
      reasoningEnabled,
      refreshSessionSummary,
      selectedKbIds,
      session.id,
      sessionDocuments,
      showError,
      skills,
      systemSettings,
      traceEnabled,
      triggerAutoTitle,
      webSearchEnabled,
      webSearchScope,
    ],
  );

  const handleSend = useCallback(async () => {
    const rawContent = input.trim();
    if (isLoading) {
      setNoticeMessage("正在加载历史消息，请稍候再发送。");
      return;
    }
    const workspaceFiles = sessionDocuments.filter(
      (doc): doc is SessionDocumentItem & { workspacePath: string } =>
        doc.source === "workspace" && Boolean(doc.workspacePath),
    );
    const hasDocs = workspaceFiles.length > 0;
    const effectiveImages = isVisionEnabled ? pendingImages : [];

    if (isUploadingDoc) {
      setNoticeMessage("文档仍在上传中，请稍候完成后再发送。");
      return;
    }

    if (!rawContent && pendingImages.length > 0 && !isVisionEnabled) {
      showError("当前模型不支持图片输入，请切换支持视觉的模型或输入文字后再发送。");
      return;
    }

    if ((!rawContent && effectiveImages.length === 0 && !hasDocs) || isStreaming || streamRef.current) {
      return;
    }

    if (pendingImages.length > 0 && !isVisionEnabled) {
      setNoticeMessage("当前模型不支持图片输入，已忽略附带图片。");
    }

    const replyTarget = replyToMessage;
    const basePrompt =
      rawContent || (hasDocs ? FILE_ONLY_FALLBACK_PROMPT : IMAGE_ONLY_FALLBACK_PROMPT);
    const displayContent = replyTarget
      ? formatQuotedReplyContent(replyTarget, basePrompt)
      : basePrompt;
    const fileManifest = buildWorkspaceFileManifest(
      workspaceFiles.map((f) => ({
        originalName: f.originalName || f.filename,
        workspacePath: f.workspacePath,
      })),
    );
    const outgoingContent = displayContent + fileManifest;

    await executeStream({
      content: outgoingContent,
      displayContent,
      autoTitleSeed: rawContent || basePrompt,
      images: effectiveImages,
      replyToId: undefined,
      restoreDraftOnError: true,
      restoreInput: rawContent,
      restoreReplyTo: replyTarget,
      appendUserMessage: true,
    });
  }, [
    executeStream,
    input,
    isLoading,
    isStreaming,
    isUploadingDoc,
    isVisionEnabled,
    pendingImages,
    replyToMessage,
    sessionDocuments,
    showError,
  ]);

  const handleStop = useCallback(async () => {
    const stream = streamRef.current;
    const controller = abortRef.current;
    const active = coordinatorRef.current.cancelActive();
    if (!active || !stream) {
      setStreamingAssistantId(null);
      setIsStreaming(false);
      return;
    }

    abortRef.current = null;
    streamRef.current = null;
    setStreamingAssistantId(null);
    setIsStreaming(false);
    controller?.abort();
    markAssistantById(stream.assistantId, "cancelled", "已停止生成。");

    try {
      await apiClient.cancelStream(active.sessionId, stream.clientMessageId, stream.messageId);
    } catch {
      setNoticeMessage("已停止本地接收，但服务端取消未确认，请刷新查看最终状态。");
    } finally {
      if (coordinatorRef.current.activeSessionId == null && streamRef.current == null) {
        void refreshSessionSummary();
      }
    }
  }, [apiClient, markAssistantById, refreshSessionSummary]);

  const handleStopTools = useCallback(async () => {
    const stream = streamRef.current;
    if (!stream) return;

    try {
      const result = await apiClient.stopTools(
        session.id,
        stream.clientMessageId,
        stream.messageId,
      );
      if (result.accepted) {
        setNoticeMessage("已请求停止后续工具调用，正在收尾生成最终回答…");
      } else if (result.reason === "no_active_run") {
        setNoticeMessage("当前生成已完成或不在工具执行阶段。");
      } else {
        setNoticeMessage("暂未受理停止工具请求，请以当前输出为准。");
      }
    } catch (error) {
      showError(error instanceof Error ? error.message : "停止工具调用失败，请重试。");
    }
  }, [apiClient, session.id, showError]);

  const handleResearchPlanDecision = useCallback(
    async (toolCallId: string, decision: ResearchPlanDecision, feedback?: string) => {
      const result = await apiClient.respondToResearchPlan(
        session.id,
        toolCallId,
        decision,
        feedback,
      );
      const noticeByDecision: Record<ResearchPlanDecision, string> = {
        approve: "已确认深度研究计划，研究继续。",
        adjust: "已提交调整意见，等待新的研究计划。",
        cancel: "已取消本轮深度研究。",
        continue: "已选择基于已有知识继续，本轮不会联网。",
      };
      setNoticeMessage(noticeByDecision[decision]);
      return result;
    },
    [apiClient, session.id],
  );

  const handleRequestDetail = useCallback(
    async (message: ChatMessage) => {
      const messageId = message.id;
      if (!canHydrateMessageDetail(detailRequestsRef.current, messageId)) return;
      updateDetailRequests((prev) => ({ ...prev, [messageId]: "loading" }));
      try {
        const detailed = await apiClient.getMessageProgress(session.id, messageId);
        setMessages((current) =>
          current.map((item) =>
            item.id === messageId ? mergeRefreshedMessages([item], [detailed])[0] ?? item : item,
          ),
        );
        updateDetailRequests((prev) => ({ ...prev, [messageId]: "loaded" }));
      } catch (error) {
        updateDetailRequests((prev) => ({ ...prev, [messageId]: "failed" }));
        showError(error instanceof Error ? error.message : "读取过程详情失败，请刷新后重试。");
      }
    },
    [apiClient, session.id, showError, updateDetailRequests],
  );

  const handleRetryAssistantMessage = useCallback(
    async (assistantMsg: ChatMessage) => {
      const assistantId = assistantMsg.id;
      if (isStreaming || streamRef.current || typeof assistantId !== "number") return;

      const declaredParentMessageId = (
        assistantMsg as ChatMessage & { parentMessageId?: unknown }
      ).parentMessageId;
      const parentUserId = findReplyTargetUserId(
        messages,
        assistantId,
        typeof declaredParentMessageId === "number" ? declaredParentMessageId : null,
      );
      if (parentUserId == null) {
        showError("未找到这条回复对应的提问（可能已被上下文压缩），请刷新后重试。");
        return;
      }

      await executeStream({
        content: "",
        images: [],
        replyToId: parentUserId,
        restoreDraftOnError: false,
        appendUserMessage: false,
        onStreamCompleted: async () => {
          try {
            await apiClient.regenerateMessage(session.id, assistantId);
          } catch {
            setNoticeMessage("新回复已生成，但旧回复未能清理；刷新后可能看到两条回复。");
          }
        },
      });
    },
    [apiClient, executeStream, isStreaming, messages, session.id, showError],
  );

  const attachPickedImages = useCallback(
    (files: PickedFile[]) => {
      if (files.length === 0) return;
      if (!isVisionEnabled) {
        showError("当前模型不支持图片输入，请切换支持视觉的模型。");
        return;
      }
      const assets = files.map(pickedFileToImageAsset);
      const result = toPendingImageAttachments(assets, pendingImages);
      if (!result.ok) {
        showError(result.message);
        return;
      }
      if (result.images.length > 0) {
        setPendingImages((prev) => mergePendingImages(prev, result.images));
      }
    },
    [isVisionEnabled, pendingImages, showError],
  );

  const handlePickImages = useCallback(async () => {
    if (!isVisionEnabled) {
      showError("当前模型不支持图片输入，请切换支持视觉的模型。");
      return;
    }
    const picker = window.aichatDesktop?.native?.pickImages;
    if (!picker) {
      showError("当前环境不支持选择本地图片。");
      return;
    }
    try {
      const picked = await picker();
      attachPickedImages(picked);
    } catch (error) {
      showError(error instanceof Error ? error.message : "选择图片失败。");
    }
  }, [attachPickedImages, isVisionEnabled, showError]);

  const handlePasteImages = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      if (!isVisionEnabled) {
        showError("当前模型不支持图片输入，请切换支持视觉的模型。");
        return;
      }
      try {
        const assets = await Promise.all(files.map(browserFileToImageAsset));
        const result = toPendingImageAttachments(assets, pendingImages);
        if (!result.ok) {
          showError(result.message);
          return;
        }
        if (result.images.length > 0) {
          setPendingImages((prev) => mergePendingImages(prev, result.images));
        }
      } catch {
        showError("读取剪贴板图片失败，请重试。");
      }
    },
    [isVisionEnabled, pendingImages, showError],
  );

  const uploadWorkspaceInputs = useCallback(
    async (files: UploadFileInput[]) => {
      if (files.length === 0 || isUploadingDoc) return;
      setIsUploadingDoc(true);
      dismissError();
      try {
        for (const file of files) {
          const uploaded = await apiClient.uploadWorkspaceFile(session.id, file);
          const nextItem: SessionDocumentItem = {
            id: -(Date.now() + Math.floor(Math.random() * 10000)),
            filename: uploaded.filename,
            originalName: uploaded.originalName,
            mimeType: uploaded.mimeType,
            fileSize: uploaded.fileSize,
            status: "ready",
            workspacePath: uploaded.workspacePath,
            source: "workspace",
          };
          setSessionDocuments((prev) => [...prev, nextItem]);
          setNoticeMessage(`已将「${uploaded.originalName || file.name}」上传到工作区。`);
        }
        if (canUsePythonTool && !pythonToolEnabled) {
          setPythonToolEnabled(true);
          onUpdatePreferences?.({ defaultPythonToolEnabled: true });
        }
      } catch (error) {
        showError(error instanceof Error ? error.message : "上传工作区文件失败。");
      } finally {
        setIsUploadingDoc(false);
      }
    },
    [
      apiClient,
      canUsePythonTool,
      dismissError,
      isUploadingDoc,
      onUpdatePreferences,
      pythonToolEnabled,
      session.id,
      showError,
    ],
  );

  const uploadRagInputs = useCallback(
    async (files: UploadFileInput[], fallbackToWorkspaceOnUnsupported = false) => {
      if (files.length === 0 || isUploadingDoc) return;
      setIsUploadingDoc(true);
      dismissError();
      try {
        for (const file of files) {
          try {
            await apiClient.uploadDocument(file, session.id);
            const docs = await apiClient.getSessionDocuments(session.id);
            setSessionDocuments((prev) => {
              const workspaceDocs = prev.filter((item) => item.source === "workspace");
              const ragDocs = docs.map((item) => ({ ...item, source: "rag" as const }));
              return [...ragDocs, ...workspaceDocs];
            });
            setNoticeMessage(`已将「${file.name}」上传到当前会话知识库。`);
          } catch (uploadError) {
            const canFallback =
              fallbackToWorkspaceOnUnsupported &&
              canUsePythonTool &&
              uploadError instanceof DesktopApiError &&
              (uploadError.status === 400 ||
                uploadError.status === 403 ||
                uploadError.status === 404 ||
                uploadError.status === 503);
            if (!canFallback) throw uploadError;

            const uploaded = await apiClient.uploadWorkspaceFile(session.id, file);
            const nextItem: SessionDocumentItem = {
              id: -(Date.now() + Math.floor(Math.random() * 10000)),
              filename: uploaded.filename,
              originalName: uploaded.originalName,
              mimeType: uploaded.mimeType,
              fileSize: uploaded.fileSize,
              status: "ready",
              workspacePath: uploaded.workspacePath,
              source: "workspace",
            };
            setSessionDocuments((prev) => [...prev, nextItem]);
            if (canUsePythonTool && !pythonToolEnabled) {
              setPythonToolEnabled(true);
              onUpdatePreferences?.({ defaultPythonToolEnabled: true });
            }
            setNoticeMessage(`已将「${uploaded.originalName || file.name}」上传到工作区。`);
          }
        }
      } catch (error) {
        showError(error instanceof Error ? error.message : "上传会话文档失败。");
      } finally {
        setIsUploadingDoc(false);
      }
    },
    [
      apiClient,
      canUsePythonTool,
      dismissError,
      isUploadingDoc,
      onUpdatePreferences,
      pythonToolEnabled,
      session.id,
      showError,
    ],
  );

  const handlePickWorkspaceFile = useCallback(async () => {
    if (isUploadingDoc) return;
    const picker = window.aichatDesktop?.native?.pickDocuments;
    if (!picker) {
      showError("当前环境不支持选择本地文件。");
      return;
    }
    const picked = await picker();
    if (picked.length > 0) {
      await uploadWorkspaceInputs(picked.map(pickedFileToUploadInput));
    }
  }, [isUploadingDoc, showError, uploadWorkspaceInputs]);

  const handlePickRagDocument = useCallback(async () => {
    if (isUploadingDoc) return;
    const picker = window.aichatDesktop?.native?.pickDocuments;
    if (!picker) {
      showError("当前环境不支持选择本地文件。");
      return;
    }
    const picked = await picker();
    if (picked.length > 0) {
      await uploadRagInputs(picked.map(pickedFileToUploadInput), false);
    }
  }, [isUploadingDoc, showError, uploadRagInputs]);

  const handleDropFiles = useCallback(
    async (files: File[]) => {
      if (files.length === 0) return;
      const imageFiles = files.filter((f) => f.type.startsWith("image/"));
      const docFiles = files.filter((f) => !f.type.startsWith("image/"));

      if (imageFiles.length > 0) {
        await handlePasteImages(imageFiles);
      }
      if (docFiles.length > 0) {
        const inputs = await Promise.all(docFiles.map(browserFileToUploadInput));
        const preferWorkspace =
          canUsePythonTool && (pythonToolEnabled || systemSettings?.ragEnabled === false);
        if (preferWorkspace) {
          await uploadWorkspaceInputs(inputs);
        } else {
          await uploadRagInputs(inputs, true);
        }
      }
    },
    [
      canUsePythonTool,
      handlePasteImages,
      pythonToolEnabled,
      systemSettings?.ragEnabled,
      uploadRagInputs,
      uploadWorkspaceInputs,
    ],
  );

  const handleDetachDocument = useCallback(
    async (docId: number) => {
      const target = sessionDocuments.find((d) => d.id === docId);
      try {
        if (target?.source === "workspace" && target.workspacePath) {
          await apiClient.deleteWorkspaceFile(session.id, target.workspacePath);
        } else {
          await apiClient.detachDocument(docId, session.id);
        }
        setSessionDocuments((prev) => prev.filter((d) => d.id !== docId));
      } catch (error) {
        showError(error instanceof Error ? error.message : "移除文档失败。");
      }
    },
    [apiClient, session.id, sessionDocuments, showError],
  );

  const handlePersistReasoningEnabled = useCallback(
    (enabled: boolean) => {
      const previous = reasoningEnabled;
      setReasoningEnabled(enabled);
      void apiClient
        .updateSession(session.id, { reasoningEnabled: enabled })
        .then(onSessionUpdated)
        .catch((error) => {
          setReasoningEnabled(previous);
          showError(
            error instanceof Error ? error.message : "保存深度思考设置失败，请重试。",
          );
        });
    },
    [apiClient, onSessionUpdated, reasoningEnabled, session.id, showError],
  );

  const handlePersistReasoningEffort = useCallback(
    (effort: ReasoningEffort) => {
      const previous = reasoningEffort;
      setReasoningEffort(effort);
      void apiClient
        .updateSession(session.id, {
          reasoningEffort: effort === "unset" ? null : effort,
        })
        .then((updated) => {
          onSessionUpdated(updated);
          onUpdatePreferences?.({ defaultReasoningEffort: effort });
        })
        .catch((error) => {
          setReasoningEffort(previous);
          showError(error instanceof Error ? error.message : "保存推理深度失败，请重试。");
        });
    },
    [apiClient, onSessionUpdated, onUpdatePreferences, reasoningEffort, session.id, showError],
  );

  const handleToggleWebSearch = useCallback(
    (nextValue?: boolean) => {
      if (!canUseWebSearch) {
        setNoticeMessage(webSearchDisabledNote || "当前未启用联网搜索。");
        return;
      }
      const next = typeof nextValue === "boolean" ? nextValue : !webSearchEnabled;
      setWebSearchEnabled(next);
      onUpdatePreferences?.({ defaultWebSearchEnabled: next });
    },
    [canUseWebSearch, onUpdatePreferences, webSearchDisabledNote, webSearchEnabled],
  );

  const handleTogglePythonTool = useCallback(
    (nextValue?: boolean) => {
      if (!canUsePythonTool) {
        setNoticeMessage(pythonToolDisabledNote || "管理员未开启 Python 工具。");
        return;
      }
      const next = typeof nextValue === "boolean" ? nextValue : !pythonToolEnabled;
      setPythonToolEnabled(next);
      onUpdatePreferences?.({ defaultPythonToolEnabled: next });
    },
    [canUsePythonTool, onUpdatePreferences, pythonToolDisabledNote, pythonToolEnabled],
  );

  const handleToggleDeepResearch = useCallback(
    (nextValue?: boolean) => {
      const next = typeof nextValue === "boolean" ? nextValue : !deepResearchEnabled;
      setDeepResearchEnabled(next);
      onUpdatePreferences?.({ defaultDeepResearchEnabled: next });
    },
    [deepResearchEnabled, onUpdatePreferences],
  );

  const handleChangeWebSearchScope = useCallback(
    (scope: string) => {
      setWebSearchScope(scope);
      onUpdatePreferences?.({ webSearchScope: scope });
    },
    [onUpdatePreferences],
  );

  const handleToggleKnowledgeBase = useCallback(
    (id: number) => {
      const previous = selectedKbIds;
      const wasSelected = previous.includes(id);
      const next = wasSelected ? previous.filter((item) => item !== id) : [...previous, id];
      setSelectedKbIds(next);
      void apiClient
        .updateSession(session.id, { knowledgeBaseIds: next })
        .then(onSessionUpdated)
        .catch((error) => {
          setSelectedKbIds((current) =>
            wasSelected
              ? current.includes(id)
                ? current
                : [...current, id]
              : current.filter((item) => item !== id),
          );
          showError(
            error instanceof Error ? error.message : "保存知识库选择失败，请重试。",
          );
        });
    },
    [apiClient, onSessionUpdated, selectedKbIds, session.id, showError],
  );

  const handleToggleSkill = useCallback(
    (skill: SkillOptionItem) => {
      const versionId = resolveSkillBindingVersion(skill);
      if (versionId == null) {
        setNoticeMessage("该 Skill 尚未有可用版本，暂时无法启用。");
        return;
      }
      if (updatingSkillIdsRef.current.has(skill.id)) return;

      const previous = enabledSkillIds;
      const wasEnabled = previous.includes(skill.id);
      const enabled = !wasEnabled;
      const next = enabled
        ? [...previous, skill.id]
        : previous.filter((id) => id !== skill.id);
      setEnabledSkillIds(next);
      updatingSkillIdsRef.current.add(skill.id);

      void apiClient
        .updateSessionSkillBinding(session.id, {
          skillId: skill.id,
          versionId,
          enabled,
        })
        .catch((error) => {
          setEnabledSkillIds((current) =>
            wasEnabled
              ? current.includes(skill.id)
                ? current
                : [...current, skill.id]
              : current.filter((id) => id !== skill.id),
          );
          showError(
            error instanceof Error ? error.message : "保存 Skill 开关失败，请重试。",
          );
        })
        .finally(() => {
          updatingSkillIdsRef.current.delete(skill.id);
        });
    },
    [apiClient, enabledSkillIds, session.id, showError],
  );

  const handleSaveSystemPrompt = useCallback(
    async (nextPrompt: string) => {
      try {
        const updated = await apiClient.updateSession(session.id, {
          systemPrompt: nextPrompt || null,
        });
        onSessionUpdated(updated);
      } catch (error) {
        showError(error instanceof Error ? error.message : "保存会话提示词失败，请重试。");
      }
    },
    [apiClient, onSessionUpdated, session.id, showError],
  );

  const activeModelLabel = useMemo(() => {
    if (session.modelLabel) return session.modelLabel;
    return activeModel?.name || session.modelRawId || "选择模型";
  }, [activeModel?.name, session.modelLabel, session.modelRawId]);

  const displayedEffortLabel = useMemo(() => {
    if (!reasoningEnabled) return "思考已关";
    return formatReasoningEffortLabel(
      resolveSessionReasoningEffort(reasoningEffort, systemSettings?.openaiReasoningEffort),
    );
  }, [reasoningEffort, reasoningEnabled, systemSettings?.openaiReasoningEffort]);

  const canSend =
    (input.trim().length > 0 ||
      (isVisionEnabled && pendingImages.length > 0) ||
      sessionDocuments.some(
        (doc) => doc.source === "workspace" && Boolean(doc.workspacePath),
      )) &&
    !isLoading &&
    !isStreaming &&
    !isUploadingDoc;

  const resolveMediaUrl = useCallback(
    (rawUrl: string) => apiClient.resolveMediaUrl(rawUrl),
    [apiClient],
  );

  return (
    <div className="chat-root" ref={chatRootRef}>
      <div className="chat-header">
        <div className="chat-header-left">
          <h2 className="chat-session-title">{session.title?.trim() || "新的对话"}</h2>
          <button
            aria-label={`选择模型与推理深度，当前 ${activeModelLabel} · ${displayedEffortLabel}`}
            className="model-effort-trigger"
            onClick={() => {
              if (isStreaming) {
                setNoticeMessage("回复生成中，请先停止生成后再切换模型。");
                return;
              }
              setModelPickerOpen(true);
            }}
            type="button"
          >
            <span className="model-effort-name">{activeModelLabel}</span>
            <span className="model-effort-divider">·</span>
            <span className="model-effort-tag">{displayedEffortLabel}</span>
            <ChevronDown size={14} style={{ flexShrink: 0 }} />
          </button>
        </div>

        <div className="chat-header-right">
          <IconButton
            disabled={isStreaming || isRefreshing}
            ghost
            icon={<RefreshCw className={isRefreshing ? "spin" : ""} size={15} />}
            label="刷新消息"
            onClick={() => void loadMessages("refresh")}
          />
          <IconButton
            ghost
            icon={<Plus size={16} />}
            label="新建对话"
            onClick={onNewChat}
          />
        </div>
      </div>

      {errorMessage ? (
        <div className="chat-banner chat-banner--error" role="alert">
          <span className="chat-banner-text">{errorMessage}</span>
          {errorKind === "load" ? (
            <button
              aria-label="重新加载消息"
              className="icon-btn icon-btn--ghost"
              onClick={() => void loadMessages("refresh")}
              style={{ width: 24, height: 24, color: "var(--danger)" }}
              type="button"
            >
              <RefreshCw size={13} />
            </button>
          ) : null}
          <button
            aria-label="关闭错误提示"
            className="icon-btn icon-btn--ghost"
            onClick={dismissError}
            style={{ width: 24, height: 24, color: "var(--danger)" }}
            type="button"
          >
            <X size={13} />
          </button>
        </div>
      ) : null}

      {noticeMessage ? (
        <div className="chat-banner chat-banner--notice" role="status">
          <span className="chat-banner-text">{noticeMessage}</span>
          <button
            aria-label="关闭提示"
            className="icon-btn icon-btn--ghost"
            onClick={() => setNoticeMessage(null)}
            style={{ width: 24, height: 24, color: "var(--signal-text)" }}
            type="button"
          >
            <X size={13} />
          </button>
        </div>
      ) : null}

      <div
        ref={viewportRef}
        className="chat-viewport"
        onScroll={(event) => {
          const el = event.currentTarget;
          const distanceFromBottom = el.scrollHeight - (el.scrollTop + el.clientHeight);
          const nearBottom = distanceFromBottom <= 96;
          shouldFollowStreamRef.current = nearBottom;
          setShowScrollToBottom(!nearBottom && messages.length > 2);
        }}
      >
        {isLoading ? (
          <div className="centered-state" style={{ marginTop: 80 }}>
            <Loader2 className="spin" color="var(--primary)" size={24} />
            <p className="centered-state-desc">正在加载历史消息…</p>
          </div>
        ) : (
          <div className="chat-column">
            {hasOlderMessages ? (
              <div className="load-older-wrap">
                <Button
                  disabled={isLoadingOlder || isStreaming}
                  icon={<History size={14} />}
                  label={isLoadingOlder ? "正在加载…" : "加载更早消息"}
                  loading={isLoadingOlder}
                  onClick={() => void handleLoadOlderMessages()}
                  size="sm"
                  variant="secondary"
                />
              </div>
            ) : null}

            {messages.length === 0 ? (
              errorMessage && errorKind === "load" ? (
                <div className="chat-empty-state">
                  <div
                    className="chat-empty-icon"
                    style={{ background: "var(--danger-surface)", color: "var(--danger)" }}
                  >
                    <CloudOff size={22} />
                  </div>
                  <h3 style={{ margin: 0, fontSize: 16 }}>消息加载失败</h3>
                  <p className="centered-state-desc">{errorMessage}</p>
                  <Button
                    icon={<RefreshCw size={14} />}
                    label="重试"
                    onClick={() => void loadMessages("refresh")}
                    size="sm"
                  />
                </div>
              ) : (
                <div className="chat-empty-state">
                  <div className="chat-empty-icon">
                    <Sparkles size={22} />
                  </div>
                  <h3 style={{ margin: 0, fontSize: 17 }}>开始新对话</h3>
                  <p className="centered-state-desc">
                    支持多模态发图与粘贴截图、工作区文件分析、知识库 RAG、深度思考时间轴与实时联网检索。
                  </p>
                </div>
              )
            ) : (
              messages.map((item) => (
                <MessageItem
                  key={item.stableKey || item.clientMessageId || String(item.id)}
                  brandName={brandName}
                  canStopTools={isStreaming && streamingAssistantId === item.id}
                  defaultCotExpanded={preferences.defaultCotExpanded}
                  endpoint={apiClient.getEndpoint()}
                  isLoadingDetail={
                    typeof item.id === "number" && detailRequests[item.id] === "loading"
                  }
                  message={item}
                  onNotice={setNoticeMessage}
                  onPreviewImage={setPreviewImageUri}
                  onReply={(msg) => {
                    if (msg.streamStatus === "streaming") {
                      setNoticeMessage("这条消息仍在发送中，生成完成后才能引用。");
                      return;
                    }
                    setReplyToMessage(msg);
                  }}
                  onRequestDetail={
                    canHydrateMessageDetail(detailRequests, item.id)
                      ? handleRequestDetail
                      : undefined
                  }
                  onResearchPlanDecision={
                    isStreaming &&
                    streamingAssistantId === item.id &&
                    coordinatorRef.current.activeSessionId === session.id
                      ? handleResearchPlanDecision
                      : undefined
                  }
                  onRetry={handleRetryAssistantMessage}
                  onStopTools={handleStopTools}
                  profileId={apiClient.getProfileId()}
                  resolveMediaUrl={resolveMediaUrl}
                />
              ))
            )}
          </div>
        )}

        {showScrollToBottom ? (
          <button
            aria-label="回到底部"
            className="scroll-bottom-btn"
            onClick={() => scrollToBottom(true)}
            type="button"
          >
            <ArrowDown size={14} />
            <span>最新消息</span>
          </button>
        ) : null}
      </div>

      <ChatComposer
        brandName={brandName}
        canSend={canSend}
        canUsePythonTool={canUsePythonTool}
        canUseWebSearch={canUseWebSearch}
        deepResearchEnabled={deepResearchEnabled}
        isStreaming={isStreaming}
        isUploadingDoc={isUploadingDoc}
        isVisionEnabled={isVisionEnabled}
        onChangeText={setInput}
        onClearReply={() => setReplyToMessage(null)}
        onDetachDocument={(id) => void handleDetachDocument(id)}
        onDropFiles={(files) => void handleDropFiles(files)}
        onOpenExtensions={() => setExtensionsOpen(true)}
        onPasteImages={(files) => void handlePasteImages(files)}
        onPickImages={() => void handlePickImages()}
        onPickRagDocument={() => void handlePickRagDocument()}
        onPickWorkspaceFile={() => void handlePickWorkspaceFile()}
        onPreviewImage={setPreviewImageUri}
        onRemoveImage={(id) =>
          setPendingImages((prev) => prev.filter((item) => item.id !== id))
        }
        onSend={() => void handleSend()}
        onStop={() => void handleStop()}
        onToggleDeepResearch={() => handleToggleDeepResearch()}
        onTogglePythonTool={() => handleTogglePythonTool()}
        onToggleReasoning={() => handlePersistReasoningEnabled(!reasoningEnabled)}
        onToggleWebSearch={() => handleToggleWebSearch()}
        pendingImages={pendingImages}
        pythonToolDisabledNote={pythonToolDisabledNote}
        pythonToolEnabled={pythonToolEnabled}
        reasoningEnabled={reasoningEnabled}
        replyToMessage={replyToMessage}
        selectedKbCount={selectedKbIds.length}
        selectedSkillsCount={enabledSkillIds.length}
        sendKeyMode={preferences.sendKeyMode}
        sessionDocuments={sessionDocuments}
        value={input}
        webSearchDisabledNote={webSearchDisabledNote}
        webSearchEnabled={webSearchEnabled}
      />

      <ModelPickerModal
        disabled={isStreaming}
        models={models}
        onChangeReasoningEffort={handlePersistReasoningEffort}
        onClose={() => setModelPickerOpen(false)}
        onSelectModel={(model) => void onSelectModel(model)}
        reasoningEffort={reasoningEffort}
        reasoningEnabled={reasoningEnabled}
        selectedConnectionId={session.connectionId ?? null}
        selectedModelId={session.modelRawId ?? null}
        visible={modelPickerOpen}
      />

      <SessionExtensionsModal
        canUsePythonTool={canUsePythonTool}
        canUseTrace={canUseTrace}
        canUseWebSearch={canUseWebSearch}
        deepResearchEnabled={deepResearchEnabled}
        enabledSkillIds={enabledSkillIds}
        knowledgeBases={knowledgeBases}
        mcpTools={mcpTools}
        onChangeDeepResearchEnabled={handleToggleDeepResearch}
        onChangePythonToolEnabled={handleTogglePythonTool}
        onChangeReasoningEffort={handlePersistReasoningEffort}
        onChangeReasoningEnabled={handlePersistReasoningEnabled}
        onChangeTraceEnabled={setTraceEnabled}
        onChangeWebSearchEnabled={handleToggleWebSearch}
        onChangeWebSearchScope={handleChangeWebSearchScope}
        onClose={() => setExtensionsOpen(false)}
        onSaveSystemPrompt={handleSaveSystemPrompt}
        onToggleKb={handleToggleKnowledgeBase}
        onToggleSkill={handleToggleSkill}
        pythonToolDisabledNote={pythonToolDisabledNote}
        pythonToolEnabled={pythonToolEnabled}
        reasoningEffort={reasoningEffort}
        reasoningEnabled={reasoningEnabled}
        selectedKbIds={selectedKbIds}
        showWebSearchScope={showWebSearchScope}
        availableWebSearchScopes={availableWebSearchScopes}
        skills={skills}
        systemPrompt={session.systemPrompt ?? ""}
        traceEnabled={traceEnabled}
        visible={extensionsOpen}
        webSearchDisabledNote={webSearchDisabledNote}
        webSearchEnabled={webSearchEnabled}
        webSearchScope={webSearchScope}
      />

      <ImageLightbox
        endpoint={apiClient.getEndpoint()}
        imageUri={previewImageUri}
        onClose={() => setPreviewImageUri(null)}
        profileId={apiClient.getProfileId()}
        visible={Boolean(previewImageUri)}
      />
    </div>
  );
}
