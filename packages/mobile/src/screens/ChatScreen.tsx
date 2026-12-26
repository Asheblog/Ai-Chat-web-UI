import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  FlatList,
  Platform,
  Pressable,
  RefreshControl,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { ChatMessage } from "../chat-types";
import { ChatComposer } from "../components/chat/ChatComposer";
import { ImagePreviewModal } from "../components/chat/ImagePreviewModal";
import { SessionExtensionsSheet } from "../components/sheets/SessionExtensionsSheet";
import {
  KeyboardAvoidingContainer,
  useKeyboardVisibility,
} from "../components/ui/KeyboardAvoidingContainer";
import {
  MobileApiError,
  type MobileApiClient,
  type ResearchPlanDecision,
} from "../mobile-api-client";
import { lightTap, successTap, warningTap } from "../native/haptics";
import {
  cleanupPickedCacheFile,
  pickDocumentFile,
  pickImagesFromLibrary,
  takePhotoWithCamera,
} from "../native/media";
import { useIncomingSharedText } from "../native/share-intent";
import { useVoiceInput } from "../native/voice-input";
import type { ChatSession, ModelItem } from "../session-types";
import type { AppTheme } from "../theme/tokens";
import { radii, spacing } from "../theme/tokens";
import type {
  KnowledgeBaseItem,
  McpSessionTool,
  MobilePreferences,
  MobileSystemSettings,
  PendingImageAttachment,
  ReasoningEffort,
  SessionDocumentItem,
  SkillOptionItem,
} from "../types/mobile";
import { mergePendingImages } from "./chat-attachment-utils";
import {
  appendAssistantContent,
  appendAssistantGeneratedImages,
  appendAssistantReasoning,
  appendAssistantToolCall,
  buildComposerSkillsPayload,
  buildWorkspaceFileManifest,
  deriveSessionTitle,
  findReplyTargetUserId,
  formatQuotedReplyContent,
  isDefaultSessionTitle,
  mergePagedOlderMessages,
  mergeRefreshedMessages,
  canHydrateMessageDetail,
  resetFailedCotDetailRequests,
  type CotDetailRequests,
  mergeRefreshedWindow,
  normalizeMessage,
  resolveSessionReasoningEffort,
  resolveWebSearchScope,
} from "./chat-message-utils";
import { ChatStreamCoordinator } from "./chat-stream-coordinator";
import { resolveSkillBindingVersion } from "./chat-skill-utils";
import { MessageBubble } from "./MessageBubble";

type ChatScreenProps = {
  apiClient: MobileApiClient;
  session: ChatSession;
  models: ModelItem[];
  preferences: MobilePreferences;
  systemSettings?: MobileSystemSettings | null;
  isAdmin?: boolean;
  clearSignal?: number;
  theme: AppTheme;
  brandName?: string | null;
  showDrawerTrigger: boolean;
  onOpenDrawer: () => void;
  onNewChat: () => void;
  onOpenModelPicker: () => void;
  onSessionUpdated: (session: Partial<ChatSession> & { id: number }) => void;
  onUpdatePreferences?: (patch: Partial<MobilePreferences>) => void;
  onStreamingChange?: (sessionId: number, streaming: boolean) => void;
};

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
  /** 请求失败时恢复的文字草稿，默认使用 content（图片-only 时为空串，而非占位指令）。 */
  restoreInput?: string;
  /** 请求失败时恢复的引用目标。 */
  restoreReplyTo?: ChatMessage | null;
  /** 重新生成时服务端复用已有提问，不再追加本地用户气泡。 */
  appendUserMessage?: boolean;
  /** 本地展示在用户气泡里的正文（当发送正文拼有工作区清单时可保持简洁展示）。 */
  displayContent?: string;
  /** 用于首条消息自动命名的纯文本。 */
  autoTitleSeed?: string;
  /** 流成功、最终刷新前执行（例如清理被替换的旧回复）。 */
  onStreamCompleted?: () => Promise<void>;
};

const MESSAGE_PAGE_SIZE = 50;
/** 图片-only 消息的回退指令，与 Web 端 buildAttachmentFallbackPrompt 保持一致。 */
const IMAGE_ONLY_FALLBACK_PROMPT = "请查看这些图片";
/** 工作区文件-only 消息的回退指令，与 Web 端 buildAttachmentFallbackPrompt 保持一致。 */
const FILE_ONLY_FALLBACK_PROMPT = "请分析工作区中的文件";

export function ChatScreen({
  apiClient,
  session,
  models,
  preferences,
  systemSettings = null,
  isAdmin = false,
  clearSignal = 0,
  theme,
  brandName = null,
  showDrawerTrigger,
  onOpenDrawer,
  onNewChat,
  onOpenModelPicker,
  onSessionUpdated,
  onUpdatePreferences,
  onStreamingChange,
}: ChatScreenProps) {
  const insets = useSafeAreaInsets();
  const isKeyboardVisible = useKeyboardVisibility();
  const containerRef = useRef<View>(null);
  const listRef = useRef<FlatList<ChatMessage>>(null);
  const coordinatorRef = useRef(new ChatStreamCoordinator());
  const abortRef = useRef<AbortController | null>(null);
  const streamRef = useRef<StreamState | null>(null);
  const messageRequestRef = useRef(0);
  const extensionsRequestRef = useRef(0);
  const updatingSkillIdsRef = useRef(new Set<number>());
  const shouldFollowStreamRef = useRef(true);
  const isUserScrollingRef = useRef(false);
  const prevClearSignalRef = useRef(clearSignal);
  const sessionTitleRef = useRef(session.title);
  sessionTitleRef.current = session.title;
  const messagesRef = useRef<ChatMessage[]>([]);
  const oldestLoadedPageRef = useRef<number | null>(null);
  const detailRequestsRef = useRef<CotDetailRequests>({});

  const [containerTopOffset, setContainerTopOffset] = useState(insets.top);
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [oldestLoadedPage, setOldestLoadedPage] = useState<number | null>(null);
  const [isLoadingOlder, setIsLoadingOlder] = useState(false);
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(true);
  const [isRefreshing, setIsRefreshing] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingAssistantId, setStreamingAssistantId] = useState<number | string | null>(null);
  const [detailRequests, setDetailRequests] = useState<CotDetailRequests>({});
  const updateDetailRequests = useCallback((update: (current: CotDetailRequests) => CotDetailRequests) => {
    const next = update(detailRequestsRef.current);
    detailRequestsRef.current = next;
    setDetailRequests(next);
  }, []);
  const [showScrollToBottom, setShowScrollToBottom] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [errorKind, setErrorKind] = useState<ErrorKind | null>(null);
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);

  const [reasoningEnabled, setReasoningEnabled] = useState(
    session.reasoningEnabled ?? systemSettings?.reasoningEnabled ?? preferences.defaultReasoningEnabled,
  );
  const [reasoningEffort, setReasoningEffort] = useState<ReasoningEffort>(() =>
    resolveSessionReasoningEffort(session.reasoningEffort, systemSettings?.openaiReasoningEffort),
  );
  const [webSearchEnabled, setWebSearchEnabled] = useState(
    preferences.defaultWebSearchEnabled,
  );
  const [pythonToolEnabled, setPythonToolEnabled] = useState(
    preferences.defaultPythonToolEnabled,
  );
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
      models.find(
        (m) => m.rawId === session.modelRawId || m.id === session.modelRawId,
      ) ?? null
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
    // 读不到系统设置（无权限 / 请求失败）不等于管理员关闭，必须区分这两种状态。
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
    setContainerTopOffset((prev) => (prev < insets.top ? insets.top : prev));
  }, [insets.top]);

  // 只同步服务端已保存的会话开关；不再因为会话对象刷新而清空草稿、附件或引用。
  // 会话切换由 WorkspaceScreen 的 key 触发组件重挂载，附件天然按会话隔离。
  useEffect(() => {
    setReasoningEnabled(
      session.reasoningEnabled ?? systemSettings?.reasoningEnabled ?? preferences.defaultReasoningEnabled,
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

  // 联网范围：显式保存值优先，其次系统设置；系统值到达后再刷新，避免被非空偏好永久遮住。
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

  // 卸载（含切换会话导致的 key 重挂载、退出登录、切换服务端）时中止本地流，
  // 并尽力通知服务端取消，避免遗留仍在生成的后台任务。
  useEffect(() => {
    return () => {
      const active = coordinatorRef.current.cancelActive();
      const stream = streamRef.current;
      abortRef.current?.abort();
      if (active && stream) {
        void apiClient
          .cancelStream(active.sessionId, stream.clientMessageId, stream.messageId)
          .catch(() => {});
      }
      abortRef.current = null;
      streamRef.current = null;
    };
  }, [apiClient]);

  const showError = useCallback((message: string, kind: ErrorKind = "action") => {
    setErrorMessage(message);
    setErrorKind(kind);
  }, []);

  const dismissError = useCallback(() => {
    setErrorMessage(null);
    setErrorKind(null);
  }, []);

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
        // 后发的刷新请求优先：丢弃旧请求的迟到响应，避免历史消息倒序覆盖。
        if (messageRequestRef.current !== requestId) return null;
        const normalized = (payload.messages ?? []).map(normalizeMessage).filter(Boolean);
        // 成功补齐的详情由消息合并保留，刷新只重新开放失败的请求。
        updateDetailRequests(resetFailedCotDetailRequests);
        if (mode === "initial") {
          setMessages(normalized);
          setOldestLoadedPage(payload.pagination?.page ?? 1);
          return { total: payload.pagination?.total, messages: normalized };
        }
        // 抽屉摘要需要同步返回；实际列表合并还要保留同批到达的过程详情。
        const snapshot = messagesRef.current;
        const previousOldestPage = oldestLoadedPageRef.current;
        const mergeWindow = (current: ChatMessage[]) =>
          mergeRefreshedWindow(
            current,
            mergeRefreshedMessages(current, normalized),
            payload.pagination?.page,
            previousOldestPage,
          );
        const window = mergeWindow(snapshot);
        setMessages((current) => current === snapshot ? window.messages : mergeWindow(current).messages);
        setOldestLoadedPage(window.oldestLoadedPage);
        return { total: payload.pagination?.total, messages: window.messages };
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

  /** 同步抽屉里的消息数与最后预览：成功、停止和服务端已保存片段的场景共用。 */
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
    if (!hasOlderMessages || isLoadingOlder || isLoading || isStreaming || oldestLoadedPage == null) {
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
  }, [hasOlderMessages, isLoading, isLoadingOlder, isStreaming, oldestLoadedPage, session.id, showError]);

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
        skillRes.value
          .filter((item) => item.sessionBinding?.enabled)
          .map((item) => item.id),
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

  useIncomingSharedText(
    useCallback((sharedText: string) => {
      setInput((prev) => (prev.trim() ? `${prev}\n${sharedText}` : sharedText));
      setNoticeMessage("已导入来自系统的分享文本。");
    }, []),
  );

  const voice = useVoiceInput({
    locale: preferences.voiceLocale,
    onTranscript: (text) => {
      setInput((prev) => (prev.trim() ? `${prev} ${text}` : text));
    },
    onUnavailable: (hint) => setNoticeMessage(hint),
    onError: showError,
  });

  const scrollToBottom = useCallback((animated = true) => {
    isUserScrollingRef.current = false;
    shouldFollowStreamRef.current = true;
    setShowScrollToBottom(false);
    listRef.current?.scrollToEnd({ animated });
  }, []);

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
          // 智能总结失败时回退到本地截断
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
        messages.filter((m) => m.role === "user").length === 0;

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
      const assistantStableKey = `local-assistant-${clientMessageId}`;
      const assistantMessage: ChatMessage = {
        id: assistantId,
        stableKey: assistantStableKey,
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
      isUserScrollingRef.current = false;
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
          // 停止 / 切换会话 / 卸载后，旧流的迟到分片不得再写入任何界面状态。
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

          if (chunk.type === "artifact" && Array.isArray(chunk.artifacts) && chunk.artifacts.length > 0) {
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
                  metrics: chunk.metrics || chunk.usage
                    ? {
                        ...(message.metrics ?? {}),
                        firstTokenLatencyMs:
                          chunk.metrics?.firstTokenLatencyMs ??
                          message.metrics?.firstTokenLatencyMs ??
                          null,
                        responseTimeMs:
                          chunk.metrics?.responseTimeMs ?? message.metrics?.responseTimeMs ?? null,
                        tokensPerSecond:
                          chunk.metrics?.tokensPerSecond ?? message.metrics?.tokensPerSecond ?? null,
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
        await successTap();

        if (options.onStreamCompleted && coordinatorRef.current.isCurrent(generation)) {
          try {
            await options.onStreamCompleted();
          } catch {
            // 清理失败由调用方给出可恢复提示，不阻断最终消息同步。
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

        await warningTap();
        const message = error instanceof Error ? error.message : "发送失败，请重试。";
        showError(message);

        if (!streamStarted) {
          setMessages((current) =>
            current.filter(
              (item) => item.id !== assistantId && item.id !== userMessage?.id,
            ),
          );
          if (restoreDraftOnError) {
            // 用用户原始草稿恢复（图片-only 时为空串），并把失败时新增的图片按 id 合并回去。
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
          `${message} 下拉刷新可同步服务端已保存内容。`,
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
      messages,
      refreshSessionSummary,
      pythonToolEnabled,
      reasoningEffort,
      reasoningEnabled,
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
    // 首屏历史尚未加载完成时发送，会在 setMessages 合并时丢失本地气泡。
    if (isLoading) {
      setNoticeMessage("正在加载历史消息，请稍候再发送。");
      return;
    }
    const workspaceFiles = sessionDocuments.filter(
      (doc): doc is SessionDocumentItem & { workspacePath: string } =>
        doc.source === "workspace" && Boolean(doc.workspacePath),
    );
    // 只有已就绪的工作区文件才能替代文字；RAG 会话文档不算可发送内容（ADR-0045）。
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

    if (
      (!rawContent && effectiveImages.length === 0 && !hasDocs) ||
      isStreaming ||
      streamRef.current
    ) {
      return;
    }

    if (pendingImages.length > 0 && !isVisionEnabled) {
      setNoticeMessage("当前模型不支持图片输入，已忽略附带图片。");
    }

    const replyTarget = replyToMessage;
    const basePrompt =
      rawContent ||
      (hasDocs ? FILE_ONLY_FALLBACK_PROMPT : IMAGE_ONLY_FALLBACK_PROMPT);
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

    // 不在启动流之前 await 触感：await 期间若用户切换会话，组件已卸载，
    // executeStream 会在卸载后才开始且再也不会被 cleanup 取消。
    void lightTap();
    await executeStream({
      content: outgoingContent,
      displayContent,
      autoTitleSeed: rawContent || basePrompt,
      images: effectiveImages,
      // 引用回复仅将引用内容拼入正文，replyToMessageId 严格保留给「重新生成」流程。
      replyToId: undefined,
      restoreDraftOnError: true,
      restoreInput: rawContent,
      restoreReplyTo: replyTarget,
      appendUserMessage: true,
    });
  }, [
    executeStream,
    input,
    isStreaming,
    isUploadingDoc,
    isVisionEnabled,
    isLoading,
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

    // 关键顺序：所有同步状态变更必须在第一个 await 之前完成，否则用户在停止的下一帧
    // 立即发送时，这里会清掉新流的 abortRef / streamRef。
    abortRef.current = null;
    streamRef.current = null;
    setStreamingAssistantId(null);
    setIsStreaming(false);
    controller?.abort();
    markAssistantById(stream.assistantId, "cancelled", "已停止生成。");
    void lightTap();

    try {
      await apiClient.cancelStream(active.sessionId, stream.clientMessageId, stream.messageId);
    } catch {
      setNoticeMessage("已停止本地接收，但服务端取消未确认，请下拉刷新查看最终状态。");
    } finally {
      // 服务端仍会保存已生成的片段；刷新摘要，避免抽屉计数与预览停留在发送前。
      // 用户若在取消请求返回前已开始新流，则跳过，防止覆盖新消息。
      if (coordinatorRef.current.activeSessionId == null && streamRef.current == null) {
        void refreshSessionSummary();
      }
    }
  }, [apiClient, markAssistantById, refreshSessionSummary]);

  const handleStopTools = useCallback(async () => {
    const stream = streamRef.current;
    if (!stream) return;

    void lightTap();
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
      void lightTap();
      // 失败由审批卡片原位呈现（与提交动作同一处），不再叠加全页面错误横幅。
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
      // 先同步占位，防止同一消息重渲染或列表重挂载时并发重复请求。
      if (!canHydrateMessageDetail(detailRequestsRef.current, messageId)) return;
      updateDetailRequests((prev) => ({ ...prev, [messageId]: "loading" }));
      try {
        const detailed = await apiClient.getMessageProgress(session.id, messageId);
        setMessages((current) =>
          current.map((item) =>
            item.id === messageId
              ? mergeRefreshedMessages([item], [detailed])[0] ?? item
              : item,
          ),
        );
        updateDetailRequests((prev) => ({ ...prev, [messageId]: "loaded" }));
      } catch (error) {
        updateDetailRequests((prev) => ({ ...prev, [messageId]: "failed" }));
        showError(error instanceof Error ? error.message : "读取过程详情失败，请下拉刷新后重试。");
      }
    },
    [apiClient, session.id, showError, updateDetailRequests],
  );

  const handleRetryAssistantMessage = useCallback(
    async (assistantMsg: ChatMessage) => {
      const assistantId = assistantMsg.id;
      if (
        isStreaming ||
        streamRef.current ||
        typeof assistantId !== "number"
      ) {
        return;
      }

      // 不调用会先删除旧回复的 /api/chat/regenerate：先复用已有用户提问生成新回复，
      // 成功后再删除被替换的旧回复。这样即使请求失败，历史中的旧答案仍然保留。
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

      void lightTap();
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
            setNoticeMessage("新回复已生成，但旧回复未能清理；下拉刷新后可能看到两条回复。");
          }
        },
      });
    },
    [apiClient, executeStream, isStreaming, messages, session.id, showError],
  );

  const handlePickCamera = useCallback(async () => {
    if (!isVisionEnabled) {
      showError("当前模型不支持图片输入，请切换支持视觉的模型。");
      return;
    }
    const result = await takePhotoWithCamera(pendingImages);
    if (!result.ok) {
      showError(result.message);
      return;
    }
    if (result.images.length > 0) {
      setPendingImages((prev) => mergePendingImages(prev, result.images));
    }
  }, [isVisionEnabled, pendingImages, showError]);

  const handlePickGallery = useCallback(async () => {
    if (!isVisionEnabled) {
      showError("当前模型不支持图片输入，请切换支持视觉的模型。");
      return;
    }
    const result = await pickImagesFromLibrary(pendingImages);
    if (!result.ok) {
      showError(result.message);
      return;
    }
    if (result.images.length > 0) {
      setPendingImages((prev) => mergePendingImages(prev, result.images));
    }
  }, [isVisionEnabled, pendingImages, showError]);

  const handlePickDocument = useCallback(async () => {
    if (isUploadingDoc) return;
    const picked = await pickDocumentFile();
    if (!picked.ok) {
      showError(picked.message);
      return;
    }
    if (!picked.file) return;

    const uploadAsWorkspaceFile = async () => {
      const uploaded = await apiClient.uploadWorkspaceFile(session.id, picked.file!);
      const nextItem: SessionDocumentItem = {
        id: -(Date.now() + Math.floor(Math.random() * 1000)),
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
      setNoticeMessage(`已将「${uploaded.originalName || picked.file!.name}」上传到工作区。`);
    };

    setIsUploadingDoc(true);
    dismissError();
    try {
      const preferWorkspaceUpload =
        canUsePythonTool && (pythonToolEnabled || systemSettings?.ragEnabled === false);

      if (preferWorkspaceUpload) {
        await uploadAsWorkspaceFile();
        return;
      }

      try {
        await apiClient.uploadDocument(picked.file, session.id);
        const docs = await apiClient.getSessionDocuments(session.id);
        setSessionDocuments((prev) => {
          const workspaceDocs = prev.filter((item) => item.source === "workspace");
          const ragDocs = docs.map((item) => ({ ...item, source: "rag" as const }));
          return [...ragDocs, ...workspaceDocs];
        });
        setNoticeMessage(`已将「${picked.file.name}」附加到当前对话。`);
      } catch (uploadError) {
        const canFallbackToWorkspace =
          canUsePythonTool &&
          uploadError instanceof MobileApiError &&
          (uploadError.status === 400 ||
            uploadError.status === 403 ||
            uploadError.status === 404 ||
            uploadError.status === 503);
        if (!canFallbackToWorkspace) {
          throw uploadError;
        }
        await uploadAsWorkspaceFile();
      }
    } catch (error) {
      showError(error instanceof Error ? error.message : "上传文档失败。");
    } finally {
      cleanupPickedCacheFile(picked.file.uri);
      setIsUploadingDoc(false);
    }
  }, [
    apiClient,
    canUsePythonTool,
    dismissError,
    isUploadingDoc,
    onUpdatePreferences,
    pythonToolEnabled,
    session.id,
    showError,
    systemSettings?.ragEnabled,
  ]);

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

  const activeModelLabel = useMemo(() => {
    if (session.modelLabel) return session.modelLabel;
    return activeModel?.name || session.modelRawId || "选择模型";
  }, [activeModel?.name, session.modelLabel, session.modelRawId]);

  const canSend =
    (input.trim().length > 0 ||
      (isVisionEnabled && pendingImages.length > 0) ||
      sessionDocuments.some(
        (doc) => doc.source === "workspace" && Boolean(doc.workspacePath),
      )) &&
    !isLoading &&
    !isStreaming &&
    !isUploadingDoc;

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
          // 最近一次显式选择供新会话继承；选 unset 也记住，表示新会话继续跟随服务端默认。
          onUpdatePreferences?.({ defaultReasoningEffort: effort });
        })
        .catch((error) => {
          setReasoningEffort(previous);
          showError(
            error instanceof Error ? error.message : "保存推理深度失败，请重试。",
          );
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
      const next = wasSelected
        ? previous.filter((item) => item !== id)
        : [...previous, id];
      setSelectedKbIds(next);
      void apiClient
        .updateSession(session.id, { knowledgeBaseIds: next })
        .then(onSessionUpdated)
        .catch((error) => {
          // 只回滚这一个知识库，避免失败请求把用户刚选中的其他知识库一起抹掉。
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
      // 已绑定的会话版本优先，否则回退到该 Skill 的默认版本；后端只接受正整数 versionId。
      // 两处都没有版本时不提交（Web 端同样直接返回），避免把开关表现成已保存。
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
          // 只回滚这一个 Skill，其他并发开关的结果不受影响。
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
        // 扩展面板的保存按钮没有错误分支，这里吞掉异常并用会话横幅告知，
        // 避免变成未处理的 Promise rejection。
        showError(
          error instanceof Error ? error.message : "保存会话提示词失败，请重试。",
        );
      }
    },
    [apiClient, onSessionUpdated, session.id, showError],
  );

  return (
    <View
      ref={containerRef}
      onLayout={() => {
        containerRef.current?.measureInWindow?.((_x, y) => {
          if (typeof y === "number" && Number.isFinite(y) && y >= insets.top) {
            setContainerTopOffset(y);
          }
        });
      }}
      style={[styles.container, { backgroundColor: theme.background }]}
    >
      <View
        style={[
          styles.header,
          { backgroundColor: theme.surface, borderBottomColor: theme.border },
        ]}
      >
        {showDrawerTrigger ? (
          <Pressable
            accessibilityLabel="打开会话列表"
            accessibilityRole="button"
            onPress={() => {
              void lightTap();
              onOpenDrawer();
            }}
            style={[styles.headerBtn, { backgroundColor: theme.surfaceSubtle }]}
          >
            <MaterialCommunityIcons color={theme.foreground} name="menu" size={20} />
          </Pressable>
        ) : (
          <View style={styles.headerSpacer} />
        )}

        <Pressable
          accessibilityLabel="切换对话模型"
          accessibilityRole="button"
          onPress={() => {
            if (isStreaming) {
              setNoticeMessage("回复生成中，请先停止生成后再切换模型。");
              return;
            }
            onOpenModelPicker();
          }}
          style={styles.headerCenter}
        >
          <Text numberOfLines={1} style={[styles.headerTitle, { color: theme.foreground }]}>
            {session.title?.trim() || "新的对话"}
          </Text>
          <View style={[styles.modelPill, { backgroundColor: theme.primarySurface }]}>
            <Text numberOfLines={1} style={[styles.modelPillText, { color: theme.signalText }]}>
              {activeModelLabel}
            </Text>
            <MaterialCommunityIcons color={theme.signalText} name="chevron-down" size={14} />
          </View>
        </Pressable>

        <Pressable
          accessibilityLabel="新建对话"
          accessibilityRole="button"
          onPress={() => {
            void lightTap();
            onNewChat();
          }}
          style={[styles.headerBtn, { backgroundColor: theme.surfaceSubtle }]}
        >
          <MaterialCommunityIcons color={theme.signalText} name="plus" size={20} />
        </Pressable>
      </View>

      {errorMessage ? (
        <View
          accessibilityLiveRegion="polite"
          accessibilityRole="alert"
          style={[
            styles.banner,
            { backgroundColor: theme.dangerSurface, borderBottomColor: theme.danger },
          ]}
        >
          <Text style={[styles.bannerText, { color: theme.danger }]}>{errorMessage}</Text>
          {errorKind === "load" ? (
            <Pressable
              accessibilityLabel="重新加载消息"
              accessibilityRole="button"
              onPress={() => void loadMessages("refresh")}
              style={styles.bannerAction}
            >
              <MaterialCommunityIcons color={theme.danger} name="reload" size={16} />
            </Pressable>
          ) : null}
          <Pressable
            accessibilityLabel="关闭错误提示"
            accessibilityRole="button"
            onPress={dismissError}
            style={styles.bannerAction}
          >
            <MaterialCommunityIcons color={theme.danger} name="close" size={16} />
          </Pressable>
        </View>
      ) : null}

      {noticeMessage ? (
        <View
          accessibilityLiveRegion="polite"
          style={[
            styles.banner,
            { backgroundColor: theme.primarySurface, borderBottomColor: theme.primary },
          ]}
        >
          <Text style={[styles.bannerText, { color: theme.signalText }]}>{noticeMessage}</Text>
          <Pressable
            accessibilityLabel="关闭提示"
            accessibilityRole="button"
            onPress={() => setNoticeMessage(null)}
            style={styles.bannerAction}
          >
            <MaterialCommunityIcons color={theme.signalText} name="close" size={16} />
          </Pressable>
        </View>
      ) : null}

      <KeyboardAvoidingContainer
        androidWindowTopInset={insets.top}
        behavior="padding"
        keyboardVerticalOffset={containerTopOffset}
        style={styles.flex}
      >
        <View style={styles.flex}>
          {isLoading ? (
            <View style={styles.centered}>
              <ActivityIndicator color={theme.primary} />
              <Text style={[styles.mutedText, { color: theme.mutedForeground }]}>
                正在加载历史消息…
              </Text>
            </View>
          ) : (
            <FlatList
              ref={listRef}
              contentContainerStyle={
                messages.length === 0 ? styles.emptyList : styles.messageList
              }
              data={messages}
              directionalLockEnabled
              extraData={preferences.defaultCotExpanded}
              keyboardDismissMode="interactive"
              keyboardShouldPersistTaps="handled"
              keyExtractor={(item) =>
                item.stableKey || item.clientMessageId || String(item.id)
              }
              ListHeaderComponent={
                hasOlderMessages ? (
                  <View style={styles.loadOlderWrap}>
                    <Pressable
                      accessibilityLabel="加载更早消息"
                      accessibilityRole="button"
                      disabled={isLoadingOlder || isStreaming}
                      onPress={() => void handleLoadOlderMessages()}
                      style={[
                        styles.loadOlderBtn,
                        {
                          backgroundColor: theme.surface,
                          borderColor: theme.borderStrong,
                          opacity: isLoadingOlder || isStreaming ? 0.6 : 1,
                        },
                      ]}
                    >
                      {isLoadingOlder ? (
                        <ActivityIndicator color={theme.primary} size="small" />
                      ) : (
                        <MaterialCommunityIcons
                          color={theme.signalText}
                          name="history"
                          size={15}
                        />
                      )}
                      <Text style={[styles.loadOlderText, { color: theme.signalText }]}>
                        {isLoadingOlder ? "正在加载…" : "加载更早消息"}
                      </Text>
                    </Pressable>
                  </View>
                ) : null
              }
              ListEmptyComponent={
                errorMessage && errorKind === "load" ? (
                  <View style={styles.emptyWrap}>
                    <View style={[styles.emptyIcon, { backgroundColor: theme.dangerSurface }]}>
                      <MaterialCommunityIcons
                        color={theme.danger}
                        name="cloud-off-outline"
                        size={24}
                      />
                    </View>
                    <Text style={[styles.emptyTitle, { color: theme.foreground }]}>
                      消息加载失败
                    </Text>
                    <Text style={[styles.emptySub, { color: theme.mutedForeground }]}>
                      {errorMessage}
                    </Text>
                    <Pressable
                      accessibilityLabel="重新加载消息"
                      accessibilityRole="button"
                      onPress={() => void loadMessages("refresh")}
                      style={[styles.retryButton, { backgroundColor: theme.primary }]}
                    >
                      <MaterialCommunityIcons
                        color={theme.primaryForeground}
                        name="reload"
                        size={16}
                      />
                      <Text style={[styles.retryButtonText, { color: theme.primaryForeground }]}>
                        重试
                      </Text>
                    </Pressable>
                  </View>
                ) : (
                  <View style={styles.emptyWrap}>
                    <View style={[styles.emptyIcon, { backgroundColor: theme.primarySurface }]}>
                      <MaterialCommunityIcons color={theme.signalText} name="star-four-points" size={24} />
                    </View>
                    <Text style={[styles.emptyTitle, { color: theme.foreground }]}>
                      开始新对话
                    </Text>
                    <Text style={[styles.emptySub, { color: theme.mutedForeground }]}>
                      支持多模态发图、文档上传、深度思考时间轴与实时联网检索。
                    </Text>
                  </View>
                )
              }
              onContentSizeChange={() => {
                if (shouldFollowStreamRef.current && messages.length > 0) {
                  listRef.current?.scrollToEnd({ animated: false });
                }
              }}
              onMomentumScrollEnd={() => {
                isUserScrollingRef.current = false;
              }}
              onScrollBeginDrag={() => {
                isUserScrollingRef.current = true;
              }}
              onScrollEndDrag={(event) => {
                const velocityY = event.nativeEvent.velocity?.y ?? 0;
                if (Math.abs(velocityY) <= 0.1) {
                  isUserScrollingRef.current = false;
                }
              }}
              onScroll={(event) => {
                const { contentOffset, contentSize, layoutMeasurement } = event.nativeEvent;
                const distanceFromBottom =
                  contentSize.height - (contentOffset.y + layoutMeasurement.height);
                const nearBottom = distanceFromBottom <= 96;
                if (isUserScrollingRef.current) {
                  shouldFollowStreamRef.current = nearBottom;
                } else if (nearBottom) {
                  shouldFollowStreamRef.current = true;
                }
                setShowScrollToBottom(
                  !nearBottom &&
                    (!isStreaming || !shouldFollowStreamRef.current) &&
                    messages.length > 2,
                );
              }}
              refreshControl={
                <RefreshControl
                  enabled={!isStreaming}
                  onRefresh={() => {
                    if (isStreaming) return;
                    void loadMessages("refresh");
                  }}
                  refreshing={isRefreshing}
                  tintColor={theme.primary}
                />
              }
              renderItem={({ item }) => (
                <MessageBubble
                  authToken={apiClient.getAuthToken()}
                  brandName={brandName}
                  canStopTools={isStreaming && streamingAssistantId === item.id}
                  defaultCotExpanded={preferences.defaultCotExpanded}
                  endpoint={apiClient.getEndpoint()}
                  isLoadingDetail={typeof item.id === "number" && detailRequests[item.id] === "loading"}
                  message={item}
                  onPreviewImage={setPreviewImageUri}
                  onReply={(msg) => {
                    if (msg.streamStatus === "streaming") {
                      setNoticeMessage("这条消息仍在发送中，生成完成后才能引用。");
                      return;
                    }
                    setReplyToMessage(msg);
                  }}
                  onRequestDetail={
                    canHydrateMessageDetail(detailRequests, item.id) ? handleRequestDetail : undefined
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
                  theme={theme}
                />
              )}
              scrollEventThrottle={100}
            />
          )}

          {showScrollToBottom ? (
            <Pressable
              accessibilityLabel="回到底部"
              onPress={() => scrollToBottom(true)}
              style={[
                styles.scrollBottomBtn,
                { backgroundColor: theme.surface, borderColor: theme.borderStrong },
              ]}
            >
              <MaterialCommunityIcons color={theme.signalText} name="arrow-down" size={16} />
              <Text style={[styles.scrollBottomText, { color: theme.signalText }]}>
                最新消息
              </Text>
            </Pressable>
          ) : null}
        </View>

        <ChatComposer
          bottomInset={Platform.OS === "android" && isKeyboardVisible ? 0 : insets.bottom}
          brandName={brandName}
          canSend={canSend}
          canUsePythonTool={canUsePythonTool}
          canUseWebSearch={canUseWebSearch}
          deepResearchEnabled={deepResearchEnabled}
          isListeningVoice={voice.isListening}
          isStreaming={isStreaming}
          isUploadingDoc={isUploadingDoc}
          isVisionEnabled={isVisionEnabled}
          onChangeText={setInput}
          onClearReply={() => setReplyToMessage(null)}
          onDetachDocument={handleDetachDocument}
          onOpenExtensions={() => setExtensionsOpen(true)}
          onPickCamera={handlePickCamera}
          onPickDocument={handlePickDocument}
          onPickGallery={handlePickGallery}
          onPressVoice={() => void voice.toggleListening()}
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
          pythonToolEnabled={pythonToolEnabled}
          reasoningEnabled={reasoningEnabled}
          replyToMessage={replyToMessage}
          selectedKbCount={selectedKbIds.length}
          selectedSkillsCount={enabledSkillIds.length}
          sessionDocuments={sessionDocuments}
          theme={theme}
          value={input}
          webSearchEnabled={webSearchEnabled}
        />
      </KeyboardAvoidingContainer>

      <SessionExtensionsSheet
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
        theme={theme}
        traceEnabled={traceEnabled}
        visible={extensionsOpen}
        webSearchDisabledNote={webSearchDisabledNote}
        webSearchEnabled={webSearchEnabled}
        webSearchScope={webSearchScope}
      />

      <ImagePreviewModal
        authToken={apiClient.getAuthToken()}
        endpoint={apiClient.getEndpoint()}
        imageUri={previewImageUri}
        onClose={() => setPreviewImageUri(null)}
        theme={theme}
        visible={Boolean(previewImageUri)}
      />
    </View>
  );
}

function createClientMessageId() {
  return `mobile-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function isAbortError(error: unknown) {
  return error instanceof Error && error.name === "AbortError";
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
  },
  flex: {
    flex: 1,
  },
  header: {
    alignItems: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    columnGap: 10,
    flexDirection: "row",
    justifyContent: "space-between",
    minHeight: 54,
    paddingHorizontal: spacing.md,
    paddingVertical: 6,
  },
  headerBtn: {
    alignItems: "center",
    borderRadius: radii.md,
    height: 44,
    justifyContent: "center",
    width: 44,
  },
  headerSpacer: {
    width: 44,
  },
  headerCenter: {
    alignItems: "center",
    flex: 1,
    rowGap: 3,
  },
  headerTitle: {
    fontSize: 15,
    fontWeight: "700",
  },
  modelPill: {
    alignItems: "center",
    borderRadius: radii.pill,
    columnGap: 4,
    flexDirection: "row",
    maxWidth: 280,
    paddingHorizontal: 10,
    paddingVertical: 2,
  },
  modelPillText: {
    flexShrink: 1,
    fontSize: 11,
    fontWeight: "600",
  },
  banner: {
    alignItems: "center",
    borderBottomWidth: StyleSheet.hairlineWidth,
    columnGap: 8,
    flexDirection: "row",
    justifyContent: "space-between",
    paddingHorizontal: spacing.md,
    paddingVertical: 2,
  },
  bannerText: {
    flex: 1,
    fontSize: 12,
    lineHeight: 18,
    paddingVertical: 4,
  },
  bannerAction: {
    alignItems: "center",
    height: 44,
    justifyContent: "center",
    width: 44,
  },
  centered: {
    alignItems: "center",
    flex: 1,
    justifyContent: "center",
    rowGap: spacing.sm,
  },
  mutedText: {
    fontSize: 13,
  },
  emptyList: {
    flexGrow: 1,
    justifyContent: "center",
    padding: spacing.xl,
  },
  emptyWrap: {
    alignItems: "center",
    rowGap: 10,
  },
  emptyIcon: {
    alignItems: "center",
    borderRadius: radii.pill,
    height: 52,
    justifyContent: "center",
    width: 52,
  },
  emptyTitle: {
    fontSize: 18,
    fontWeight: "700",
  },
  emptySub: {
    fontSize: 13,
    lineHeight: 20,
    maxWidth: 280,
    textAlign: "center",
  },
  messageList: {
    padding: spacing.lg,
    rowGap: spacing.lg,
  },
  loadOlderWrap: {
    alignItems: "center",
    paddingBottom: spacing.sm,
  },
  loadOlderBtn: {
    alignItems: "center",
    borderRadius: radii.pill,
    borderWidth: 1,
    columnGap: 6,
    flexDirection: "row",
    minHeight: 36,
    paddingHorizontal: 14,
    paddingVertical: 6,
  },
  loadOlderText: {
    fontSize: 12,
    fontWeight: "600",
  },
  retryButton: {
    alignItems: "center",
    borderRadius: radii.pill,
    columnGap: 6,
    flexDirection: "row",
    justifyContent: "center",
    minHeight: 44,
    paddingHorizontal: 18,
  },
  retryButtonText: {
    fontSize: 13,
    fontWeight: "700",
  },
  scrollBottomBtn: {
    alignItems: "center",
    alignSelf: "center",
    borderRadius: radii.pill,
    borderWidth: 1,
    bottom: 12,
    columnGap: 4,
    flexDirection: "row",
    paddingHorizontal: 14,
    paddingVertical: 8,
    position: "absolute",
  },
  scrollBottomText: {
    fontSize: 12,
    fontWeight: "600",
  },
});
