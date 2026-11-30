import { createChatExecutionEventBridge } from './chat-execution-event-bridge'
import type { ExecutionSseEvent } from '@aichat/shared/execution-contract'

export interface ProxyChatStreamToExecutionOptions {
  legacyResponse: Response
  sessionId: number
  runKey: string
  sourceId?: string
  onEvent?: (event: ExecutionSseEvent) => void | Promise<void>
}

const tryParseJson = (value: string): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(value)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return null
  } catch {
    return null
  }
}

export const proxyChatStreamToExecution = (
  options: ProxyChatStreamToExecutionOptions,
): Response => {
  const { legacyResponse, sessionId, runKey, sourceId, onEvent } = options

  const contentType = legacyResponse.headers.get('content-type') || ''
  if (!contentType.toLowerCase().includes('text/event-stream')) {
    return legacyResponse
  }

  if (!legacyResponse.body) {
    return legacyResponse
  }

  const bridge = createChatExecutionEventBridge({
    runKey,
    sessionId,
    sourceId,
  })

  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const reader = legacyResponse.body.getReader()
  let downstreamClosed = false

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      let buffer = ''
      let previousLineWasComment = false
      let terminalEmitted = false

      const safeEnqueueText = (text: string): boolean => {
        if (downstreamClosed) return false
        try {
          controller.enqueue(encoder.encode(text))
          return true
        } catch {
          downstreamClosed = true
          return false
        }
      }

      const pushSsePayload = (payload: unknown) =>
        safeEnqueueText(`data: ${JSON.stringify(payload)}\n\n`)

      const emitEvents = async (events: ExecutionSseEvent[]) => {
        for (const event of events) {
          if (event.type === 'complete') {
            terminalEmitted = true
          }
          pushSsePayload(event)
          if (onEvent) {
            await onEvent(event)
          }
        }
      }

      try {
        while (true) {
          const { value, done } = await reader.read()
          if (value) {
            buffer += decoder.decode(value, { stream: true })
            while (true) {
              const newlineIndex = buffer.indexOf('\n')
              if (newlineIndex === -1) break
              const rawLine = buffer.slice(0, newlineIndex)
              buffer = buffer.slice(newlineIndex + 1)
              const line = rawLine.replace(/\r$/, '')
              if (!line) {
                if (previousLineWasComment) safeEnqueueText(`${rawLine}\n`)
                previousLineWasComment = false
                continue
              }
              previousLineWasComment = line.startsWith(':')
              if (previousLineWasComment) {
                safeEnqueueText(`${rawLine}\n`)
                continue
              }
              if (!line.startsWith('data:')) continue
              const payloadRaw = line.slice(5).trimStart()
              if (!payloadRaw) continue
              if (payloadRaw === '[DONE]') {
                terminalEmitted = true
                continue
              }
              const parsed = tryParseJson(payloadRaw)
              if (!parsed) continue
              const events = bridge.consume(parsed)
              await emitEvents(events)
            }
          }
          if (done) {
            break
          }
        }

        if (!terminalEmitted) {
          const fallbackEvents = bridge.consume({ type: 'complete' })
          await emitEvents(fallbackEvents)
        }
        safeEnqueueText('data: [DONE]\n\n')
        if (!downstreamClosed) {
          try {
            controller.close()
          } catch {}
        }
      } catch (error) {
        try {
          const events = bridge.consume({
            type: 'error',
            error: error instanceof Error ? error.message : 'Stream proxy failed',
          })
          await emitEvents(events)
          safeEnqueueText('data: [DONE]\n\n')
          if (!downstreamClosed) {
            try {
              controller.close()
            } catch {}
          }
        } catch {
          if (!downstreamClosed) {
            try {
              controller.error(error)
            } catch {}
          }
        }
      } finally {
        reader.releaseLock()
      }
    },
    cancel() {
      downstreamClosed = true
    },
  })

  const headers = new Headers(legacyResponse.headers)
  headers.set('Content-Type', 'text/event-stream; charset=utf-8')
  headers.set('Cache-Control', 'no-cache, no-transform')
  headers.set('Connection', 'keep-alive')
  headers.set('X-Accel-Buffering', 'no')

  return new Response(stream, {
    status: legacyResponse.status,
    statusText: legacyResponse.statusText,
    headers,
  })
}
