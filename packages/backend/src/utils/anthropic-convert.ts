/**
 * Anthropic Messages API <-> OpenAI Chat Completions 请求/响应转换。
 *
 * 只负责：内部 Chat Completions 请求 -> Anthropic Messages 请求；
 * Anthropic 非流式响应 -> 内部 chat.completion。
 */

import {
  convertUsage,
  createToolCallId,
  isRecord,
  mapStopReason,
  toNumber,
} from './anthropic-shared'
import { resolveAnthropicEffort } from './anthropic-effort'
import { buildToolImageEvidenceParts, type ToolImageEvidence } from './tool-image-evidence'

const ANTHROPIC_DEFAULT_MAX_TOKENS = 4096

/**
 * Anthropic 现行的强度控制是 output_config.effort（行为信号，作用于全部输出 token）。
 * 旧的手动 thinking budget 已 deprecated：Claude 4.7+ 直接 400，只在自定义请求体显式给出时保留。
 * effort 的支持面按模型区分（见 utils/anthropic-effort），未列入官方支持列表的模型不下发。
 */
const resolveOutputEffort = (body: Record<string, any>): string | null =>
  resolveAnthropicEffort(
    typeof body.model === 'string' ? body.model : null,
    typeof body.reasoning_effort === 'string' ? body.reasoning_effort : null,
  )

type AnthropicContentBlock = Record<string, unknown>
type AnthropicMessage = { role: 'user' | 'assistant'; content: AnthropicContentBlock[] }

type ChatMessage = {
  role?: string
  content?: unknown
  tool_calls?: Array<{
    id?: string
    type?: string
    function?: { name?: string; arguments?: string | Record<string, unknown> }
  }>
  tool_call_id?: string
  imageEvidence?: ToolImageEvidence
  thinking_blocks?: Array<Record<string, unknown>>
}



const flattenText = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => {
      if (typeof part === 'string') return part
      if (!isRecord(part)) return ''
      if (part.type === 'text' && typeof part.text === 'string') return part.text
      if (part.type === 'input_text' && typeof part.text === 'string') return part.text
      return ''
    })
    .filter(Boolean)
    .join('\n')
}


const parseToolArguments = (raw: unknown): Record<string, unknown> => {
  if (isRecord(raw)) return raw
  if (typeof raw !== 'string' || !raw.trim()) return {}
  try {
    const parsed = JSON.parse(raw)
    return isRecord(parsed) ? parsed : {}
  } catch {
    return {}
  }
}

const toImageBlock = (url: string): AnthropicContentBlock | null => {
  const dataUrl = /^data:([^;]+);base64,([\s\S]*)$/.exec(url)
  if (dataUrl) {
    return {
      type: 'image',
      source: {
        type: 'base64',
        media_type: dataUrl[1],
        data: dataUrl[2],
      },
    }
  }
  if (/^https?:\/\//i.test(url)) {
    return { type: 'image', source: { type: 'url', url } }
  }
  return null
}

const toAnthropicContent = (content: unknown): AnthropicContentBlock[] => {
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : []
  }
  if (!Array.isArray(content)) return []
  const blocks: AnthropicContentBlock[] = []
  for (const part of content) {
    if (typeof part === 'string') {
      if (part) blocks.push({ type: 'text', text: part })
      continue
    }
    if (!isRecord(part)) continue
    if ((part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string' && part.text) {
      blocks.push({ type: 'text', text: part.text })
      continue
    }
    if (part.type === 'image_url') {
      const url = part.image_url?.url
      if (typeof url === 'string' && url) {
        const block = toImageBlock(url)
        if (block) blocks.push(block)
      }
    }
  }
  return blocks
}

const toToolResultContent = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    const text = flattenText(content)
    if (text) return text
  }
  if (content == null) return ''
  try {
    return JSON.stringify(content)
  } catch {
    return String(content)
  }
}

const convertTools = (tools: unknown): AnthropicContentBlock[] | undefined => {
  if (!Array.isArray(tools) || tools.length === 0) return undefined
  const converted: AnthropicContentBlock[] = []
  for (const tool of tools) {
    if (!isRecord(tool)) continue
    const fn = isRecord(tool.function) ? tool.function : null
    if (fn) {
      const name = typeof fn.name === 'string' ? fn.name.trim() : ''
      if (!name) continue
      converted.push({
        name,
        description: typeof fn.description === 'string' ? fn.description : '',
        input_schema: isRecord(fn.parameters)
          ? fn.parameters
          : { type: 'object', properties: {} },
      })
      continue
    }
    if (typeof tool.name === 'string' && tool.name.trim()) {
      converted.push({
        name: tool.name.trim(),
        description: typeof tool.description === 'string' ? tool.description : '',
        input_schema: isRecord(tool.input_schema)
          ? tool.input_schema
          : { type: 'object', properties: {} },
      })
    }
  }
  return converted.length > 0 ? converted : undefined
}

const convertToolChoice = (choice: unknown): { toolChoice?: Record<string, unknown> } => {
  if (typeof choice === 'string') {
    const normalized = choice.trim().toLowerCase()
    if (normalized === 'none') return { toolChoice: { type: 'none' } }
    if (normalized === 'required' || normalized === 'any') return { toolChoice: { type: 'any' } }
    if (normalized === 'auto') return { toolChoice: { type: 'auto' } }
    return {}
  }
  if (isRecord(choice)) {
    const fn = isRecord(choice.function) ? choice.function : null
    const name = typeof fn?.name === 'string' ? fn.name : typeof choice.name === 'string' ? choice.name : ''
    if (name) return { toolChoice: { type: 'tool', name } }
    if (typeof choice.type === 'string') {
      const type = choice.type.trim().toLowerCase()
      if (type === 'none') return { toolChoice: { type: 'none' } }
      if (type === 'auto' || type === 'any') return { toolChoice: { type } }
    }
  }
  return {}
}

const isCacheableMessageBlock = (block: AnthropicContentBlock): boolean => {
  const type = typeof block.type === 'string' ? block.type : ''
  if (!type || type === 'thinking' || type === 'redacted_thinking') return false
  if (type === 'text') {
    return typeof block.text === 'string' && block.text.trim().length > 0
  }
  if (type === 'tool_result') {
    if (typeof block.content === 'string') return block.content.length > 0
    if (Array.isArray(block.content)) return block.content.length > 0
    return false
  }
  if (type === 'tool_use') {
    return typeof block.name === 'string' && block.name.length > 0
  }
  if (type === 'image' || type === 'document') {
    return Boolean(block.source)
  }
  return false
}

const isVolatileTimeSuffixBlock = (block: AnthropicContentBlock): boolean =>
  block.type === 'text' &&
  typeof block.text === 'string' &&
  (/\[当前时间:\s*[^\]]+\]/.test(block.text) || block.text.trimStart().startsWith('[参考文档]\n'))

const findLastCacheableBlockIndex = (
  blocks: AnthropicContentBlock[],
  maxIndex = blocks.length - 1,
): number => {
  for (let i = Math.min(maxIndex, blocks.length - 1); i >= 0; i -= 1) {
    if (isCacheableMessageBlock(blocks[i])) return i
  }
  return -1
}

const applyAnthropicMessageCacheBreakpoints = (
  messages: AnthropicMessage[],
  maxBreakpoints: number,
): void => {
  if (maxBreakpoints <= 0 || messages.length === 0) return

  let placed = 0
  const markedBlocks = new Set<AnthropicContentBlock>()
  const markBlock = (block: AnthropicContentBlock | undefined): boolean => {
    if (!block || placed >= maxBreakpoints || markedBlocks.has(block)) return false
    if (!isCacheableMessageBlock(block)) return false
    block.cache_control = { type: 'ephemeral' }
    markedBlocks.add(block)
    placed += 1
    return true
  }

  let markedLastMessage = false
  const lastMsg = messages[messages.length - 1]
  if (lastMsg?.role === 'user' && lastMsg.content.length > 0) {
    for (let i = lastMsg.content.length - 1; i >= 0; i -= 1) {
      if (lastMsg.content[i]?.type === 'tool_result' && isCacheableMessageBlock(lastMsg.content[i])) {
        markedLastMessage = markBlock(lastMsg.content[i])
        break
      }
    }
    if (
      !markedLastMessage &&
      lastMsg.content.length >= 2 &&
      isVolatileTimeSuffixBlock(lastMsg.content[lastMsg.content.length - 1])
    ) {
      const idx = findLastCacheableBlockIndex(lastMsg.content, lastMsg.content.length - 2)
      if (idx >= 0) {
        markedLastMessage = markBlock(lastMsg.content[idx])
      }
    }
  }

  let firstPriorMarkedIdx = -1
  for (let i = messages.length - 2; i >= 0 && placed < maxBreakpoints; i -= 1) {
    const idx = findLastCacheableBlockIndex(messages[i].content)
    if (idx >= 0 && markBlock(messages[i].content[idx])) {
      firstPriorMarkedIdx = i
      break
    }
  }

  if (!markedLastMessage && firstPriorMarkedIdx >= 2 && placed < maxBreakpoints) {
    for (let i = firstPriorMarkedIdx - 2; i >= 0 && placed < maxBreakpoints; i -= 1) {
      const idx = findLastCacheableBlockIndex(messages[i].content)
      if (idx >= 0 && markBlock(messages[i].content[idx])) {
        break
      }
    }
  }
}

/** 只有调用方显式给出 thinking budget 时才走旧的 enabled+budget_tokens 通道。 */
const resolveExplicitThinkingBudget = (body: Record<string, any>): number | null => {
  if (!isRecord(body.thinking) || body.thinking.type !== 'enabled') return null
  const explicit = toNumber(body.thinking.budget_tokens)
  return explicit && explicit > 0 ? Math.floor(explicit) : 4096
}

/**
 * 把内部 OpenAI Chat Completions 请求体转换为 Anthropic Messages 请求体。
 * 输入不会被修改。
 */

export function convertChatCompletionsRequestToAnthropic(requestBody: any): any {
  const body = isRecord(requestBody) ? requestBody : {}
  const messages = Array.isArray(body.messages) ? (body.messages as ChatMessage[]) : []

  const systemParts: string[] = []
  const anthropicMessages: AnthropicMessage[] = []
  const pushMessage = (role: 'user' | 'assistant', blocks: AnthropicContentBlock[]) => {
    if (blocks.length === 0) return
    const last = anthropicMessages[anthropicMessages.length - 1]
    if (last && last.role === role) {
      last.content.push(...blocks)
      return
    }
    anthropicMessages.push({ role, content: blocks })
  }

  for (const message of messages) {
    if (!isRecord(message)) continue
    const role = typeof message.role === 'string' ? message.role.toLowerCase() : 'user'
    if (role === 'system' || role === 'developer') {
      const text = flattenText(message.content)
      if (text) systemParts.push(text)
      continue
    }
    if (role === 'tool') {
      const toolUseId = typeof message.tool_call_id === 'string' ? message.tool_call_id : ''
      if (!toolUseId) continue
      const text = toToolResultContent(message.content)
      pushMessage('user', [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: message.imageEvidence
            ? toAnthropicContent(buildToolImageEvidenceParts(text, message.imageEvidence))
            : text,
        },
      ])
      continue
    }
    if (role === 'assistant') {
      const thinkingBlocks: AnthropicContentBlock[] = []
      const rawThinkingBlocks = Array.isArray(message.thinking_blocks) ? message.thinking_blocks : []
      for (const block of rawThinkingBlocks) {
        if (!isRecord(block)) continue
        if (
          block.type === 'thinking' &&
          typeof block.thinking === 'string' &&
          typeof block.signature === 'string' &&
          block.signature
        ) {
          thinkingBlocks.push({
            type: 'thinking',
            thinking: block.thinking,
            signature: block.signature,
          })
        } else if (block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data) {
          thinkingBlocks.push({ type: 'redacted_thinking', data: block.data })
        }
      }
      const blocks = [...thinkingBlocks, ...toAnthropicContent(message.content)]
      const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      for (const call of toolCalls) {
        const name = typeof call?.function?.name === 'string' ? call.function.name.trim() : ''
        if (!name) continue
        blocks.push({
          type: 'tool_use',
          id: typeof call.id === 'string' && call.id ? call.id : createToolCallId(),
          name,
          input: parseToolArguments(call?.function?.arguments),
        })
      }
      pushMessage('assistant', blocks)
      continue
    }
    pushMessage('user', toAnthropicContent(message.content))
  }

  const resolvedSystem =
    systemParts.join('\n\n').trim() ||
    (typeof body.system === 'string' ? body.system : '')

  let maxTokens = Math.floor(
    toNumber(body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens) ??
      ANTHROPIC_DEFAULT_MAX_TOKENS,
  )
  if (!Number.isFinite(maxTokens) || maxTokens <= 0) {
    maxTokens = ANTHROPIC_DEFAULT_MAX_TOKENS
  }

  const enablePromptCache = body.prompt_cache !== false

  const next: Record<string, any> = {
    model: typeof body.model === 'string' ? body.model : undefined,
    messages: anthropicMessages,
    max_tokens: maxTokens,
    stream: Boolean(body.stream),
  }

  let usedCacheBreakpoints = 0
  if (resolvedSystem) {
    next.system = [
      enablePromptCache
        ? { type: 'text', text: resolvedSystem, cache_control: { type: 'ephemeral' } }
        : { type: 'text', text: resolvedSystem },
    ]
    if (enablePromptCache) {
      usedCacheBreakpoints += 1
    }
  }

  const temperature = toNumber(body.temperature)
  if (temperature != null) {
    next.temperature = Math.min(1, Math.max(0, temperature))
  }
  const topP = toNumber(body.top_p)
  if (topP != null) next.top_p = topP
  const topK = toNumber(body.top_k)
  if (topK != null) next.top_k = Math.floor(topK)

  const stop = body.stop ?? body.stop_sequences
  if (typeof stop === 'string' && stop) {
    next.stop_sequences = [stop]
  } else if (Array.isArray(stop)) {
    const sequences = stop.filter((item): item is string => typeof item === 'string' && item.length > 0)
    if (sequences.length > 0) next.stop_sequences = sequences
  }

  if (isRecord(body.metadata) && typeof body.metadata.user_id === 'string' && body.metadata.user_id) {
    next.metadata = { user_id: body.metadata.user_id }
  }

  const { toolChoice } = convertToolChoice(body.tool_choice)
  const tools = convertTools(body.tools)
  if (tools) {
    if (enablePromptCache && tools.length > 0) {
      tools[tools.length - 1].cache_control = { type: 'ephemeral' }
      usedCacheBreakpoints += 1
    }
    next.tools = tools
    next.tool_choice = toolChoice ?? { type: 'auto' }
  }

  if (enablePromptCache) {
    const maxMessageBreakpoints = Math.min(2, Math.max(0, 4 - usedCacheBreakpoints))
    applyAnthropicMessageCacheBreakpoints(anthropicMessages, maxMessageBreakpoints)
  }

  const explicitThinkingBudget = resolveExplicitThinkingBudget(body)
  if (explicitThinkingBudget && explicitThinkingBudget > 0) {
    // Anthropic 要求 budget_tokens < max_tokens，否则直接 400。
    maxTokens = Math.max(maxTokens, explicitThinkingBudget + 1024)
    next.max_tokens = maxTokens
    next.thinking = {
      type: 'enabled',
      budget_tokens: Math.min(explicitThinkingBudget, maxTokens - 1),
    }
  } else {
    const effort = resolveOutputEffort({ model: next.model, reasoning_effort: body.reasoning_effort })
    if (effort) next.output_config = { effort }
  }

  return next
}


export function convertAnthropicMessageToChatCompletion(message: any): any {
  if (!isRecord(message)) return message
  if (Array.isArray(message.choices)) return message

  if (message.type === 'error' || isRecord(message.error)) {
    const error = isRecord(message.error) ? message.error : {}
    return {
      error: {
        message: typeof error.message === 'string' ? error.message : 'Anthropic request failed',
        type: typeof error.type === 'string' ? error.type : 'provider_error',
      },
    }
  }

  const contentBlocks = Array.isArray(message.content) ? message.content : []
  const textParts: string[] = typeof message.content === 'string' ? [message.content] : []
  const reasoningParts: string[] = []
  const thinkingBlocks: Array<Record<string, unknown>> = []
  const toolCalls: any[] = []

  for (const block of contentBlocks) {
    if (!isRecord(block)) continue
    if (block.type === 'text' && typeof block.text === 'string') {
      textParts.push(block.text)
      continue
    }
    if (block.type === 'thinking' && typeof block.thinking === 'string') {
      reasoningParts.push(block.thinking)
      if (typeof block.signature === 'string' && block.signature) {
        thinkingBlocks.push({
          type: 'thinking',
          thinking: block.thinking,
          signature: block.signature,
        })
      }
      continue
    }
    if (block.type === 'redacted_thinking' && typeof block.data === 'string' && block.data) {
      thinkingBlocks.push({ type: 'redacted_thinking', data: block.data })
      continue
    }
    if (block.type === 'tool_use') {
      const name = typeof block.name === 'string' ? block.name : ''
      if (!name) continue
      const id =
        typeof block.id === 'string' && block.id
          ? block.id
          : createToolCallId()
      toolCalls.push({
        id,
        type: 'function',
        function: {
          name,
          arguments: JSON.stringify(isRecord(block.input) ? block.input : {}),
        },
      })
    }
  }

  const messagePayload: Record<string, any> = {
    role: 'assistant',
    content: textParts.join(''),
  }
  if (reasoningParts.length > 0) {
    messagePayload.reasoning_content = reasoningParts.join('')
  }
  if (thinkingBlocks.length > 0) {
    messagePayload.thinking_blocks = thinkingBlocks
  }
  if (toolCalls.length > 0) {
    messagePayload.tool_calls = toolCalls
  }

  const result: Record<string, any> = {
    id: typeof message.id === 'string' ? message.id : 'chatcmpl-' + Date.now(),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: typeof message.model === 'string' ? message.model : '',
    choices: [
      {
        index: 0,
        message: messagePayload,
        finish_reason: mapStopReason(message.stop_reason),
      },
    ],
  }
  const usage = convertUsage(message.usage)
  if (usage) result.usage = usage
  return result
}
