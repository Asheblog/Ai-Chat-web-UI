import { parseStreamLines } from '@aichat/shared/chat-stream-parser'
import type { ExecutionSseEvent } from '@aichat/shared/execution-contract'
import { proxyChatStreamToExecution } from '../chat-stream-proxy'

const encoder = new TextEncoder()

const createSseResponse = (chunks: string[]) => {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk))
      }
      controller.close()
    },
  })

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
    },
  })
}

describe('proxyChatStreamToExecution', () => {
  it('forwards SSE comment heartbeats verbatim without sending them to onEvent', async () => {
    const events: ExecutionSseEvent[] = []
    const legacyResponse = createSseResponse([
      ': ping\n\n',
      'data: {"type":"start","messageId":1,"assistantMessageId":2,"assistantClientMessageId":"a-2"}\n\n',
      ': ping  \r',
      '\n\r\n',
      'data: {"type":"complete","content":"ok"}\n\n',
    ])

    const proxied = proxyChatStreamToExecution({
      legacyResponse,
      sessionId: 10,
      runKey: 'run-1',
      onEvent: (event) => {
        events.push(event)
      },
    })

    const output = await proxied.text()

    expect(output).toContain(': ping\n\n')
    expect(output).toContain(': ping  \r\n\r\n')
    expect(events.length).toBeGreaterThan(0)
    expect(events.some((event) => JSON.stringify(event).includes('ping'))).toBe(false)
    expect(events.map((event) => event.type)).toEqual([
      'run_start',
      'plan_ready',
      'step_start',
      'step_complete',
      'run_complete',
      'complete',
    ])
  })

  it('produces valid execution SSE stream with interleaved pings that parseStreamLines completes cleanly', async () => {
    const legacyResponse = createSseResponse([
      'data: {"type":"start","messageId":11,"assistantMessageId":22,"assistantClientMessageId":"a-22"}\n\n',
      ': ping\n\n',
      'data: {"type":"content","content":"Hello "}\n\n',
      ': ping\n\n',
      'data: {"type":"content","content":"world"}\n\n',
      'data: {"type":"complete","content":"Hello world"}\n\n',
    ])

    const proxied = proxyChatStreamToExecution({
      legacyResponse,
      sessionId: 42,
      runKey: 'run-ping-2',
    })

    const text = await proxied.text()
    expect(text.endsWith('data: [DONE]\n\n')).toBe(true)

    const parsed = parseStreamLines(text, true)
    expect(parsed.completed).toBe(true)
    expect(parsed.terminated).toBe(true)
    expect(parsed.chunks).toEqual([
      {
        type: 'start',
        messageId: 11,
        assistantMessageId: 22,
        assistantClientMessageId: 'a-22',
      },
      { type: 'content', content: 'Hello ' },
      { type: 'content', content: 'world' },
      { type: 'complete', content: 'Hello world' },
    ])
  })

  it('continues draining upstream and firing onEvent when downstream reader cancels early', async () => {
    let upstreamController!: ReadableStreamDefaultController<Uint8Array>
    const upstreamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        upstreamController = controller
      },
    })

    const legacyResponse = new Response(upstreamBody, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
      },
    })

    const receivedEvents: ExecutionSseEvent[] = []
    let resolveTerminal!: () => void
    const terminalReached = new Promise<void>((resolve) => {
      resolveTerminal = resolve
    })

    const proxied = proxyChatStreamToExecution({
      legacyResponse,
      sessionId: 77,
      runKey: 'run-cancel-drain',
      onEvent: (event) => {
        receivedEvents.push(event)
        if (event.type === 'complete') {
          resolveTerminal()
        }
      },
    })

    const reader = proxied.body!.getReader()
    upstreamController.enqueue(
      encoder.encode(
        'data: {"type":"start","messageId":1,"assistantMessageId":2,"assistantClientMessageId":"a-cancel"}\n\n',
      ),
    )

    const firstRead = await reader.read()
    expect(firstRead.done).toBe(false)

    await expect(reader.cancel('client disconnected')).resolves.toBeUndefined()

    upstreamController.enqueue(encoder.encode(': ping\n\n'))
    upstreamController.enqueue(encoder.encode('data: {"type":"content","content":"still running"}\n\n'))
    upstreamController.enqueue(encoder.encode('data: {"type":"complete","content":"still running"}\n\n'))
    upstreamController.close()

    await terminalReached

    expect(receivedEvents.map((event) => event.type)).toEqual([
      'run_start',
      'plan_ready',
      'step_start',
      'step_delta',
      'step_complete',
      'run_complete',
      'complete',
    ])
    expect(receivedEvents.some((event) => event.type === 'step_complete')).toBe(true)
  })
})
