import type { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import type { PrismaClient } from '@prisma/client';
import { actorMiddleware } from '../../../middleware/auth';
import type { Actor, ApiResponse, UsageQuotaSnapshot } from '../../../types';
import { serializeQuotaSnapshot } from '../../../services/quota/legacy-utils';
import { cleanupAnonymousSessions } from '../../../services/cleanup/legacy-utils';
import { BackendLogger as log } from '../../../utils/logger';
import { TaskTraceRecorder, type TaskTraceStatus, truncateString } from '../../../utils/task-trace';
import { shouldEnableTaskTrace } from '../../../services/task-trace/legacy-utils';
import { redactHeadersForTrace, summarizeBodyForTrace, summarizeErrorForTrace } from '../../../utils/trace-helpers';
import {
  QuotaExceededError,
  extendAnonymousSession,
  sendMessageSchema,
  sessionOwnershipClause,
} from '../chat-common';
import { createUserMessageWithQuota } from '../services/message-service';
import {
  ChatCompletionServiceError,
  type NonStreamChatService,
} from '../services/non-stream-chat-service';
import {
  type ConversationCompressionService,
} from '../services/conversation-compression-service';
import {
  loadPreStreamTurnContext,
  loadPreStreamHistorySnapshot,
  ungroupedMessagesFromSnapshot,
} from '../../../services/chat/request-context';
import { resolveContextEnabledForActor } from '../../../agent-runtime/request-options';

export interface ChatCompletionRoutesDeps {
  prisma: PrismaClient
  nonStreamService: NonStreamChatService
  conversationCompressionService: ConversationCompressionService
}

export const registerChatCompletionRoutes = (
  router: Hono,
  deps: ChatCompletionRoutesDeps,
) => {
  const { prisma, nonStreamService, conversationCompressionService } = deps
  router.post('/completion', actorMiddleware, zValidator('json', sendMessageSchema), async (c) => {
    let traceRecorder: TaskTraceRecorder | null = null
    let traceStatus: TaskTraceStatus = 'running'
    let traceError: string | null = null
    const traceMetadataExtras: Record<string, unknown> = {}
    try {
      const actor = c.get('actor') as Actor;
      const payload = c.req.valid('json') as any;
      const { sessionId, content, images } = payload;
      const traceToggle = typeof payload?.traceEnabled === 'boolean' ? payload.traceEnabled : undefined;
      // 压缩门与请求构建共用同一解析结果，避免两处各自判断
      const resolvedContextEnabled = resolveContextEnabledForActor({
        actor,
        payloadContextEnabled: payload?.contextEnabled,
      });

      const session = await prisma.chatSession.findFirst({
        where: {
          id: sessionId,
          ...sessionOwnershipClause(actor),
        },
        include: { connection: true },
      });
      if (!session) {
        return c.json<ApiResponse>({ success: false, error: 'Chat session not found' }, 404);
      }
      if (!session.connectionId || !session.connection || !session.modelRawId) {
        return c.json<ApiResponse>({ success: false, error: 'Session model not selected' }, 400);
      }

      await extendAnonymousSession(actor, sessionId);

      const clientMessageIdInput = typeof payload?.clientMessageId === 'string' ? payload.clientMessageId.trim() : '';
      const clientMessageId = clientMessageIdInput || null;
      const now = new Date();

      const traceDecision = await shouldEnableTaskTrace({
        actor,
        requestFlag: traceToggle,
        env: process.env.NODE_ENV,
      })
      traceRecorder = await TaskTraceRecorder.create({
        enabled: traceDecision.enabled,
        sessionId,
        actorIdentifier: actor.identifier,
        traceLevel: traceDecision.traceLevel,
        metadata: {
          provider: session.connection.provider,
          model: session.modelRawId,
          connectionId: session.connectionId,
          mode: 'completion',
        },
        maxEvents: traceDecision.config.maxEvents,
      })
      if (!traceRecorder) {
        throw new Error('Trace recorder not initialized')
      }
      traceRecorder.log('request:init', {
        sessionId,
        clientMessageId,
        hasImages: Boolean(images?.length),
        contentPreview: truncateString(content || '', 200),
      })
      traceRecorder.log('http:client_request', {
        route: '/api/chat/completion',
        direction: 'inbound',
        actor: actor.identifier,
        actorType: actor.type,
        sessionId,
        clientMessageId,
        contentPreview: truncateString(content || '', 200),
        imagesCount: Array.isArray(images) ? images.length : 0,
        traceRequested: traceToggle ?? null,
      })

      let quotaSnapshot: UsageQuotaSnapshot | null = null;
      let userMessageRecord: { id: number; createdAt: Date } | null = null;

      try {
        const result = await createUserMessageWithQuota({
          actor,
          sessionId,
          content,
          clientMessageId,
          images,
          now,
        });
        quotaSnapshot = result.quotaSnapshot;
        userMessageRecord = {
          id: Number((result.userMessage as any)?.id),
          createdAt: (result.userMessage as any)?.createdAt as Date,
        };
      } catch (error) {
        if (error instanceof QuotaExceededError) {
          traceStatus = 'error'
          traceError = 'Daily quota exhausted'
          traceRecorder?.log('http:client_response', {
            route: '/api/chat/completion',
            direction: 'inbound',
            sessionId,
            actor: actor.identifier,
            status: 429,
            quota: serializeQuotaSnapshot(error.snapshot),
            error: 'Daily quota exhausted',
          })
          return c.json({
            success: false,
            error: 'Daily quota exhausted',
            quota: serializeQuotaSnapshot(error.snapshot),
            requiredLogin: actor.type !== 'user',
          }, 429);
        }
        throw error;
      }

      if (actor.type === 'anonymous') {
        cleanupAnonymousSessions({ activeSessionId: sessionId }).catch((error) => {
          log.debug('Anonymous cleanup error', error);
        });
      }

      const historyUpperBound = userMessageRecord?.createdAt ?? null;
      let turnContext = await loadPreStreamTurnContext(prisma, {
        sessionId,
        historyUpperBound,
      });

      try {
        if (resolvedContextEnabled) {
          const compressionResult = await conversationCompressionService.compressIfNeeded({
            session: session as any,
            actorContent: content,
            protectedMessageId: userMessageRecord?.id ?? null,
            historyUpperBound,
            systemSettings: turnContext.systemSettings,
            historyMessages: ungroupedMessagesFromSnapshot(turnContext.history),
          });
          if (compressionResult.applied) {
            turnContext = {
              systemSettings: turnContext.systemSettings,
              history: await loadPreStreamHistorySnapshot(prisma, {
                sessionId,
                historyUpperBound,
              }),
            };
          }
        }
      } catch (compressionError) {
        log.warn('[chat completion] context compression failed, fallback to normal flow', {
          sessionId,
          error: compressionError instanceof Error ? compressionError.message : compressionError,
        });
      }

      let completionResult;
      try {
        completionResult = await nonStreamService.execute({
          session: session as any,
          payload,
          content,
          images,
          quotaSnapshot,
          traceRecorder,
          personalPrompt: actor.type === 'user' ? actor.personalPrompt ?? null : null,
          contextEnabled: resolvedContextEnabled,
          historyUpperBound,
          systemSettings: turnContext.systemSettings,
          historySnapshot: turnContext.history,
          currentUserMessageId: userMessageRecord?.id ?? null,
        });
      } catch (error) {
        if (error instanceof ChatCompletionServiceError) {
          traceStatus = 'error'
          traceError = error.message
          traceRecorder?.log('http:client_response', {
            route: '/api/chat/completion',
            direction: 'inbound',
            sessionId,
            actor: actor.identifier,
            status: error.statusCode as any,
            error: error.message,
          })
          return c.json<ApiResponse>({ success: false, error: error.message }, error.statusCode as any);
        }
        throw error;
      }

      const serializedQuota = completionResult.quotaSnapshot
        ? serializeQuotaSnapshot(completionResult.quotaSnapshot)
        : null;

      traceRecorder?.log('http:client_response', {
        route: '/api/chat/completion',
        direction: 'inbound',
        sessionId,
        actor: actor.identifier,
        status: 200,
        contentPreview: truncateString(completionResult.content, 200),
        usage: completionResult.usage,
        quota: serializedQuota,
      })
      traceStatus = 'completed'
      traceMetadataExtras.finalUsage = completionResult.usage
      traceMetadataExtras.quota = serializedQuota

      return c.json<ApiResponse<{ content: string; usage: typeof completionResult.usage; quota?: ReturnType<typeof serializeQuotaSnapshot> | null }>>({
        success: true,
        data: {
          content: completionResult.content,
          usage: completionResult.usage,
          quota: serializedQuota,
        },
      });
    } catch (error) {
      console.error('Chat completion error:', error);
      traceStatus = 'error'
      traceError = (error as Error)?.message || String(error)
      traceRecorder?.log('http:client_response', {
        route: '/api/chat/completion',
        direction: 'inbound',
        actor: (() => {
          try { return (c.get('actor') as Actor | undefined)?.identifier; }
          catch { return undefined; }
        })(),
        status: 500,
        error: summarizeErrorForTrace(error),
      })
      return c.json<ApiResponse>({ success: false, error: 'Failed to process non-stream completion' }, 500);
    } finally {
      if (traceRecorder?.isEnabled()) {
        const finalStatus = traceStatus === 'running'
          ? (traceError ? 'error' : 'completed')
          : traceStatus
        await traceRecorder.finalize(finalStatus, {
          metadata: traceMetadataExtras,
          error: traceError,
        })
      }
    }
  });
};
