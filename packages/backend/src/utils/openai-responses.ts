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

const isSelfContainedReasoningItem = (item: any): boolean => {
  if (!item || typeof item !== 'object' || item.type !== 'reasoning') return false
  const hasContent = Array.isArray(item.content) && item.content.length > 0
  const hasEncrypted =
    typeof item.encrypted_content === 'string' && item.encrypted_content.trim().length > 0
  return hasContent || hasEncrypted
}

const cloneReplayableReasoningItem = (item: any): Record<string, unknown> => {
  const cloned: Record<string, unknown> = { type: 'reasoning' }
  if (typeof item.id === 'string' && item.id) cloned.id = item.id
  if (Array.isArray(item.summary) && item.summary.length > 0) cloned.summary = item.summary
  if (Array.isArray(item.content) && item.content.length > 0) cloned.content = item.content
  if (typeof item.encrypted_content === 'string' && item.encrypted_content.trim().length > 0) {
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
    if (!isSelfContainedReasoningItem(item)) continue
    items.push(cloneReplayableReasoningItem(item))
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
    const validToolCalls: Array<{ callId: string; name: string; args: string }> = []
    for (const call of toolCalls) {
      const callId = typeof call?.id === 'string' ? call.id : null
      const name = typeof call?.function?.name === 'string' ? call.function.name : null
      const args = typeof call?.function?.arguments === 'string' ? call.function.arguments : ''
      if (!callId || !name) continue
      validToolCalls.push({ callId, name, args: args || '' })
    }

    if (
      role === 'assistant' &&
      (parts.length > 0 || validToolCalls.length > 0) &&
      Array.isArray(msg.responses_reasoning_items)
    ) {
      for (const item of msg.responses_reasoning_items) {
        if (!isSelfContainedReasoningItem(item)) continue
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

    for (const call of validToolCalls) {
      input.push({
        type: 'function_call',
        call_id: call.callId,
        name: call.name,
        arguments: call.args,
      })
    }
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

