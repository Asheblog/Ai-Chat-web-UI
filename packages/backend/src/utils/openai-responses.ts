import { buildToolImageEvidenceParts } from './tool-image-evidence'

export type ResponsesStreamEventExtraction =
  | {
      kind: 'delta'
      contentDelta?: string
      reasoningDelta?: string
    }
  | {
      kind: 'done'
      status: 'completed' | 'failed' | 'incomplete'
      response: any
      usage?: any
    }
  | {
      kind: 'ignored'
    }

export function isOpenAIResponsesStreamEvent(payload: any): boolean {
  return typeof payload?.type === 'string' && payload.type.startsWith('response.')
}

export function extractOpenAIResponsesStreamEvent(payload: any): ResponsesStreamEventExtraction | null {
  if (!isOpenAIResponsesStreamEvent(payload)) return null
  const type = payload.type as string

  if (type === 'response.output_text.delta') {
    return {
      kind: 'delta',
      contentDelta: typeof payload?.delta === 'string' ? payload.delta : '',
    }
  }

  if (type === 'response.reasoning_text.delta' || type === 'response.reasoning_summary_text.delta') {
    return {
      kind: 'delta',
      reasoningDelta: typeof payload?.delta === 'string' ? payload.delta : '',
    }
  }

  if (type === 'response.completed' || type === 'response.failed' || type === 'response.incomplete') {
    const status =
      type === 'response.completed' ? 'completed' : type === 'response.failed' ? 'failed' : 'incomplete'
    const response = payload?.response ?? null
    return {
      kind: 'done',
      status,
      response,
      usage: response?.usage ?? null,
    }
  }

  return { kind: 'ignored' }
}

function normalizeRole(role: unknown): 'user' | 'assistant' | 'system' | 'developer' {
  const r = (typeof role === 'string' ? role : '').toLowerCase()
  if (r === 'assistant') return 'assistant'
  if (r === 'system') return 'system'
  if (r === 'developer') return 'developer'
  return 'user'
}

function toInputParts(
  content: any,
): Array<{ type: 'input_text'; text: string } | { type: 'input_image'; detail: 'auto'; image_url?: string | null }> {
  if (typeof content === 'string') {
    const text = content
    return text ? [{ type: 'input_text', text }] : []
  }
  if (!Array.isArray(content)) return []
  const parts: Array<
    { type: 'input_text'; text: string } | { type: 'input_image'; detail: 'auto'; image_url?: string | null }
  > = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string' && part.text) {
      parts.push({ type: 'input_text', text: part.text })
      continue
    }
    if (part.type === 'image_url') {
      const url = part?.image_url?.url
      if (typeof url === 'string' && url) {
        parts.push({ type: 'input_image', detail: 'auto', image_url: url })
      }
      continue
    }
  }
  return parts
}

const isNonEmptyString = (value: unknown): value is string =>
  typeof value === 'string' && value.trim().length > 0

const hasReasoningContent = (item: any): boolean =>
  (typeof item?.content === 'string' && item.content.length > 0) ||
  (Array.isArray(item?.content) && item.content.length > 0)

const isReplayableReasoningItem = (item: any): boolean => {
  if (!item || typeof item !== 'object' || item.type !== 'reasoning') return false
  if (hasReasoningContent(item)) return true
  if (isNonEmptyString(item.encrypted_content)) return true
  // OpenAI stored responses return reasoning items referenced by id (+ summary, often empty).
  // DeepSeek returns plain-text content without id/summary; summary is unsupported there.
  return isNonEmptyString(item.id)
}

const cloneReplayableReasoningItem = (item: any): Record<string, unknown> => {
  const cloned: Record<string, unknown> = { type: 'reasoning' }
  const hasId = isNonEmptyString(item.id)
  if (hasId) cloned.id = item.id
  if (Array.isArray(item.summary)) {
    cloned.summary = item.summary
  } else if (hasId) {
    // OpenAI ResponseReasoningItemParam requires summary whenever a stored id is replayed.
    // DeepSeek plain-text reasoning items carry no id, so they remain summary-free.
    cloned.summary = []
  }
  if (typeof item.content === 'string') {
    if (item.content.length > 0) cloned.content = item.content
  } else if (Array.isArray(item.content) && item.content.length > 0) {
    cloned.content = item.content
  }
  if (isNonEmptyString(item.encrypted_content)) {
    cloned.encrypted_content = item.encrypted_content
  }
  return cloned
}

export function extractReplayableReasoningItemsFromResponsesOutput(
  output: unknown,
): Array<Record<string, unknown>> {
  if (!Array.isArray(output)) return []
  const items: Array<Record<string, unknown>> = []
  for (const item of output) {
    if (!isReplayableReasoningItem(item)) continue
    items.push(cloneReplayableReasoningItem(item))
  }
  return items
}

const cloneReplayableAssistantMessage = (item: any): Record<string, unknown> | null => {
  if (!item || typeof item !== 'object' || item.type !== 'message' || item.role !== 'assistant') return null
  const content = Array.isArray(item.content) ? item.content : []
  const replayableContent = content.filter(
    (part: any) =>
      part && typeof part === 'object' &&
      (part.type === 'output_text' || part.type === 'refusal' || part.type === 'input_text'),
  )
  if (replayableContent.length === 0) return null
  const message: Record<string, unknown> = {
    type: 'message',
    role: 'assistant',
    content: replayableContent.map((part: any) => {
      if (part.type !== 'output_text' && part.type !== 'refusal') return part
      if (part.type === 'output_text') {
        return { type: 'output_text', text: part.text, annotations: Array.isArray(part.annotations) ? part.annotations : [] }
      }
      return part
    }),
  }
  if (isNonEmptyString(item.phase)) message.phase = item.phase
  return message
}

const cloneReplayableFunctionCall = (item: any): Record<string, unknown> | null => {
  if (!item || typeof item !== 'object' || item.type !== 'function_call') return null
  const callId = isNonEmptyString(item.call_id) ? item.call_id : item.id
  const name = isNonEmptyString(item.name) ? item.name : null
  if (!isNonEmptyString(callId) || !name) return null
  const rawArgs = item.arguments
  const args =
    typeof rawArgs === 'string'
      ? rawArgs
      : rawArgs && typeof rawArgs === 'object'
        ? JSON.stringify(rawArgs)
        : ''
  return {
    type: 'function_call',
    call_id: callId,
    name,
    arguments: args,
  }
}

/**
 * Preserve the model's response output items in their original order for manual replay
 * (OpenAI requires reasoning / message / function_call items to stay in output order).
 * Host messages should persist this array as `responses_replay_items`.
 */
export function extractReplayableResponsesItemsFromOutput(
  output: unknown,
): Array<Record<string, unknown>> {
  if (!Array.isArray(output)) return []
  const items: Array<Record<string, unknown>> = []
  for (const item of output) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'reasoning') {
      if (isReplayableReasoningItem(item)) items.push(cloneReplayableReasoningItem(item))
      continue
    }
    if (item.type === 'message') {
      const message = cloneReplayableAssistantMessage(item)
      if (message) items.push(message)
      continue
    }
    if (item.type === 'function_call') {
      const call = cloneReplayableFunctionCall(item)
      if (call) items.push(call)
    }
  }
  return items
}

export function convertChatCompletionsMessagesToResponsesInput(messages: any[]): any[] {
  const input: any[] = []
  const list = Array.isArray(messages) ? messages : []

  for (const msg of list) {
    if (!msg || typeof msg !== 'object') continue
    const role = normalizeRole(msg.role)

    if (msg.role === 'tool' || role === 'user' && msg.tool_call_id) {
      const callId = msg.tool_call_id
      if (typeof callId === 'string' && callId) {
        const text = typeof msg.content === 'string' ? msg.content : JSON.stringify(msg.content ?? '')
        input.push({
          type: 'function_call_output',
          call_id: callId,
          output: msg.role === 'tool' && msg.imageEvidence
            ? toInputParts(buildToolImageEvidenceParts(text, msg.imageEvidence))
            : text,
        })
      }
      continue
    }

    const parts = toInputParts(msg.content)
    const toolCalls = Array.isArray(msg.tool_calls) ? msg.tool_calls : []
    const validToolCalls = new Map<string, { type: 'function_call'; call_id: string; name: string; arguments: string }>()
    for (const call of toolCalls) {
      const callId = typeof call?.id === 'string' ? call.id : null
      const name = typeof call?.function?.name === 'string' ? call.function.name : null
      const args = typeof call?.function?.arguments === 'string' ? call.function.arguments : ''
      if (!callId || !name) continue
      validToolCalls.set(callId, { type: 'function_call', call_id: callId, name, arguments: args })
    }

    const replayItems = role === 'assistant' && (parts.length > 0 || validToolCalls.size > 0)
      ? extractReplayableResponsesItemsFromOutput(msg.responses_replay_items)
      : []
    if (replayItems.length > 0) {
      // 工具链可能已修复或补齐调用；以实际将要配对的 tool_calls 为准。
      const pendingCalls = new Map(validToolCalls)
      const ordered = []
      for (const item of replayItems) {
        if (item.type !== 'function_call') {
          ordered.push(item)
          continue
        }
        const id = item.call_id as string
        const call = pendingCalls.get(id)
        if (call) {
          ordered.push(call)
          pendingCalls.delete(id)
        }
      }
      if (pendingCalls.size === 0 && (parts.length === 0 || ordered.some((item) => item.type === 'message'))) {
        input.push(...ordered)
        continue
      }
      input.push(...replayItems.filter((item) => item.type === 'reasoning'))
    }

    if (
      role === 'assistant' &&
      replayItems.length === 0 &&
      (parts.length > 0 || validToolCalls.size > 0) &&
      Array.isArray(msg.responses_reasoning_items)
    ) {
      for (const item of msg.responses_reasoning_items) {
        if (!isReplayableReasoningItem(item)) continue
        input.push(cloneReplayableReasoningItem(item))
      }
    }

    if (parts.length > 0) {
      input.push({
        type: 'message',
        role,
        content: role === 'assistant'
          ? parts.map((part) => part.type === 'input_text'
            ? { type: 'output_text', text: part.text, annotations: [] }
            : part)
          : parts,
      })
    }

    input.push(...validToolCalls.values())
  }

  return input
}

function convertChatCompletionsToolsToResponses(tools: unknown): unknown {
  if (!Array.isArray(tools)) return tools
  return tools.map((tool) => {
    if (!tool || typeof tool !== 'object') return tool
    const t = tool as Record<string, unknown>
    // Responses function tools are internally tagged: { type, name, description, parameters, strict? }
    // Chat Completions uses external tagging: { type, function: { name, ... } }
    if (t.type === 'function' && t.function && typeof t.function === 'object' && !('name' in t)) {
      const fn = t.function as Record<string, unknown>
      const next: Record<string, unknown> = {
        type: 'function',
        name: fn.name,
        description: fn.description,
        parameters: fn.parameters,
      }
      if ('strict' in fn) next.strict = fn.strict
      return next
    }
    return tool
  })
}

function convertChatCompletionsToolChoiceToResponses(toolChoice: unknown): unknown {
  if (!toolChoice || typeof toolChoice !== 'object') return toolChoice
  const tc = toolChoice as Record<string, unknown>
  if (tc.type === 'function' && tc.function && typeof tc.function === 'object' && !('name' in tc)) {
    const fn = tc.function as Record<string, unknown>
    return { type: 'function', name: fn.name }
  }
  return toolChoice
}

export function convertChatCompletionsRequestToResponses(requestBody: any): any {
  const body = requestBody && typeof requestBody === 'object' ? { ...requestBody } : {}
  const messages = Array.isArray(body.messages) ? body.messages : []

  const maxOutputTokens =
    body.max_output_tokens ??
    body.max_tokens ??
    body.max_completion_tokens ??
    undefined

  const reasoningEffort = body.reasoning_effort

  const next: any = {
    model: body.model,
    input: convertChatCompletionsMessagesToResponsesInput(messages),
    stream: Boolean(body.stream),
    temperature: body.temperature,
    top_p: body.top_p,
    metadata: body.metadata,
    tools: convertChatCompletionsToolsToResponses(body.tools),
    tool_choice: convertChatCompletionsToolChoiceToResponses(body.tool_choice),
    parallel_tool_calls: body.parallel_tool_calls,
  }

  if (typeof maxOutputTokens === 'number') {
    next.max_output_tokens = maxOutputTokens
  }

  if (typeof reasoningEffort === 'string' && reasoningEffort.trim()) {
    next.reasoning = { effort: reasoningEffort.trim() }
  }

  if (typeof body.prompt_cache_key === 'string' && body.prompt_cache_key.trim()) {
    next.prompt_cache_key = body.prompt_cache_key.trim()
  }

  if (typeof body.prompt_cache_retention === 'string' && body.prompt_cache_retention.trim()) {
    next.prompt_cache_retention = body.prompt_cache_retention.trim()
  }

  if (typeof body.previous_response_id === 'string' && body.previous_response_id.trim()) {
    next.previous_response_id = body.previous_response_id.trim()
  }

  return next
}

export function extractTextFromResponsesResponse(response: any): string {
  const output = Array.isArray(response?.output) ? response.output : []
  let text = ''
  for (const item of output) {
    if (!item || typeof item !== 'object') continue
    if (item.type !== 'message' || item.role !== 'assistant') continue
    const content = Array.isArray(item.content) ? item.content : []
    for (const part of content) {
      if (part?.type === 'output_text' && typeof part.text === 'string') {
        text += part.text
      }
    }
  }
  return text
}

export function extractReasoningFromResponsesResponse(response: any): string | null {
  const output = Array.isArray(response?.output) ? response.output : []
  const chunks: string[] = []
  for (const item of output) {
    if (!item || typeof item !== 'object') continue
    if (item.type !== 'reasoning') continue
    const summary = Array.isArray(item.summary) ? item.summary : []
    for (const s of summary) {
      if (s?.type === 'summary_text' && typeof s.text === 'string' && s.text.trim()) {
        chunks.push(s.text.trim())
      }
    }
    const content = Array.isArray(item.content) ? item.content : []
    for (const c of content) {
      if (c?.type === 'reasoning_text' && typeof c.text === 'string' && c.text.trim()) {
        chunks.push(c.text.trim())
      }
    }
  }
  const joined = chunks.join('\n').trim()
  return joined ? joined : null
}

