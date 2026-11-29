import type {
  GeneratedImage,
  ChatStreamChunk,
  UsageStats,
  WorkspaceArtifact,
} from "@aichat/shared/chat-stream-contract";
import type { RichMessagePayload } from "@aichat/shared/rich-payload";
import type { ToolEvent } from "@aichat/shared/tool-events";
import type { Pagination } from "@aichat/shared/api-contract";
import type { ReasoningEffort } from "./types/mobile";

export type ChatMessageRole = "user" | "assistant" | "system" | "compressedGroup";

export type ChatMessageMetrics = {
  promptTokens?: number | null;
  completionTokens?: number | null;
  totalTokens?: number | null;
  firstTokenLatencyMs?: number | null;
  responseTimeMs?: number | null;
  tokensPerSecond?: number | null;
};

export type ChatMessage = {
  id: number | string;
  stableKey?: string;
  streamedLocally?: true;
  sessionId: number;
  role: ChatMessageRole | string;
  content: string;
  clientMessageId: string | null;
  parentMessageId?: number | null;
  variantIndex?: number | null;
  reasoning?: string | null;
  streamReasoning?: string | null;
  reasoningDurationSeconds?: number | null;
  toolEvents?: ToolEvent[];
  images?: string[];
  generatedImages?: GeneratedImage[];
  artifacts?: WorkspaceArtifact[];
  richPayload?: RichMessagePayload | null;
  usage?: UsageStats | null;
  metrics?: ChatMessageMetrics | null;
  compressedMessages?: Array<{
    id: number;
    role: string;
    content: string;
    createdAt: string;
  }>;
  messageGroupId?: number | null;
  /** 压缩组是否展开；后端 messageGroup 投影返回，未投影时缺失。 */
  expanded?: boolean;
  metadata?: Record<string, unknown> | null;
  replyToMessageId?: number | null;
  streamStatus?: string | null;
  streamError?: string | null;
  createdAt: string;
};

export type MessagePagination = Pagination;

export type MessageListPayload = {
  messages: ChatMessage[];
  pagination: MessagePagination;
};

export type { ChatStreamChunk };

export type StreamMessagePayload = {
  sessionId: number;
  content?: string;
  clientMessageId: string;
  replyToMessageId?: number;
  images?: Array<{ data: string; mime: string }>;
  reasoningEnabled?: boolean;
  reasoningEffort?: Exclude<ReasoningEffort, "unset">;
  saveReasoning?: boolean;
  traceEnabled?: boolean;
  contextEnabled?: boolean;
  skills?: {
    builtin?: string[];
    enabled?: Array<{
      skillId: number;
      versionId: number;
      overrides?: Record<string, unknown>;
    }>;
    overrides?: Record<string, Record<string, unknown>>;
  };
  knowledgeBaseIds?: number[];
};
