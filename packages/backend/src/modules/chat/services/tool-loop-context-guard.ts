import { Tokenizer } from '../../../services/tokenizer/legacy-utils'

export type ToolLoopGuardMode = 'normal' | 'aggressive'

export interface ToolLoopContextGuardParams {
  messages: any[]
  contextLimit: number
  mode?: ToolLoopGuardMode
}

export interface ToolLoopContextGuardResult {
  messages: any[]
  changed: boolean
  beforeTokens: number
  afterTokens: number
  targetTokens: number
}

type BudgetMessage = { role: string; content: string }

const NORMAL_TARGET_RATIO = 0.82
const AGGRESSIVE_TARGET_RATIO = 0.6
const NORMAL_TOOL_CONTENT_CHARS = 1000
const AGGRESSIVE_TOOL_CONTENT_CHARS = 320
const NORMAL_GENERIC_CONTENT_CHARS = 480
const AGGRESSIVE_GENERIC_CONTENT_CHARS = 160
const NORMAL_TAIL_PROTECT = 6
const AGGRESSIVE_TAIL_PROTECT = 3
const MIN_TARGET_TOKENS = 256

const toStringSafe = (value: unknown): string => {
  if (typeof value === 'string') return value
  if (value == null) return ''
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

const flattenForBudget = (content: unknown): string => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return toStringSafe(content)
  return content
    .map((part: any) => {
      if (!part || typeof part !== 'object') return ''
      if (part.type === 'text') return toStringSafe(part.text)
      if (part.type === 'image_url') return '[image]'
      return toStringSafe(part)
    })
    .filter(Boolean)
    .join('\n')
}

const truncateText = (text: string, limit: number): string => {
  if (!text || limit <= 0) return ''
  if (text.length <= limit) return text
  const omitted = text.length - limit
  return `${text.slice(0, limit)}\n...[已截断 ${omitted} 字符]`
}

const toBudgetMessages = (messages: any[]): BudgetMessage[] =>
  messages.map((msg) => ({
    role: typeof msg?.role === 'string' && msg.role ? msg.role : 'user',
    content: flattenForBudget(msg?.content),
  }))

const countTokens = async (messages: any[]): Promise<number> =>
  Tokenizer.countConversationTokens(toBudgetMessages(messages))

const buildToolSummary = (raw: string, maxChars: number): string => {
  const excerpt = truncateText(raw, maxChars)
  return `[工具结果已压缩，保留关键摘录]\n${excerpt || '(空结果)'}`
}

const isToolCallAssistantMessage = (msg: any): boolean =>
  msg?.role === 'assistant' && (Boolean(msg?.tool_calls) || Boolean(msg?.function_call))

const groupToolLoopMessages = (messages: any[]): any[][] => {
  const groups: any[][] = []
  for (let i = 0; i < messages.length;) {
    const msg = messages[i]
    let end = i + 1
    if (msg.role === 'assistant' && Array.isArray(msg.tool_calls)) {
      const callIds = new Set(msg.tool_calls.map((call: any) => call?.id))
      while (messages[end]?.role === 'tool' && callIds.has(messages[end].tool_call_id)) end += 1
    } else if (msg.role === 'assistant' && msg.function_call) {
      // 旧版并行协议先写一批 function_call，再写对应的 function 结果。
      while (messages[end]?.role === 'assistant' && messages[end].function_call) end += 1
      while (messages[end]?.role === 'function') end += 1
    }
    groups.push(messages.slice(i, end))
    i = end
  }
  return groups
}

export async function guardToolLoopMessages(
  params: ToolLoopContextGuardParams,
): Promise<ToolLoopContextGuardResult> {
  const mode: ToolLoopGuardMode = params.mode === 'aggressive' ? 'aggressive' : 'normal'
  const targetRatio = mode === 'aggressive' ? AGGRESSIVE_TARGET_RATIO : NORMAL_TARGET_RATIO
  const contextLimit = Number.isFinite(params.contextLimit) && params.contextLimit > 0
    ? Math.floor(params.contextLimit)
    : MIN_TARGET_TOKENS
  const targetTokens = Math.max(MIN_TARGET_TOKENS, Math.floor(contextLimit * targetRatio))
  const input = Array.isArray(params.messages) ? params.messages : []
  const mutable = input.map((msg) => ({ ...msg }))

  const beforeTokens = await countTokens(mutable)
  if (beforeTokens <= targetTokens) {
    return {
      messages: mutable,
      changed: false,
      beforeTokens,
      afterTokens: beforeTokens,
      targetTokens,
    }
  }

  const tailProtect = mode === 'aggressive' ? AGGRESSIVE_TAIL_PROTECT : NORMAL_TAIL_PROTECT
  const toolContentChars = mode === 'aggressive' ? AGGRESSIVE_TOOL_CONTENT_CHARS : NORMAL_TOOL_CONTENT_CHARS
  const genericContentChars = mode === 'aggressive' ? AGGRESSIVE_GENERIC_CONTENT_CHARS : NORMAL_GENERIC_CONTENT_CHARS

  const groups = groupToolLoopMessages(mutable)
  const essential = new Set<any>()
  for (const msg of mutable) {
    if (msg?.role !== 'system') break
    essential.add(msg)
  }
  for (let i = Math.max(0, mutable.length - tailProtect); i < mutable.length; i += 1) {
    essential.add(mutable[i])
  }
  let currentUserIndex = mutable.length - 1
  while (currentUserIndex >= 0 && mutable[currentUserIndex].role !== 'user') currentUserIndex -= 1
  if (currentUserIndex >= 0) essential.add(mutable[currentUserIndex])
  for (const group of groups) {
    if (group.some((msg) => essential.has(msg))) group.forEach((msg) => essential.add(msg))
  }
  const preserved = new Set(essential)
  if (currentUserIndex >= 0) {
    for (const msg of mutable.slice(currentUserIndex)) preserved.add(msg)
  }

  let changed = false

  // Step 1: 优先压缩非受保护的较早 tool 结果
  for (let i = 0; i < mutable.length; i += 1) {
    const msg = mutable[i]
    if (!msg || preserved.has(msg)) continue
    if (msg.role !== 'tool') continue
    const raw = flattenForBudget(msg.content)
    if (raw.length <= toolContentChars) continue
    const next = buildToolSummary(raw, toolContentChars)
    if (next !== msg.content && next.length < raw.length) {
      msg.content = next
      changed = true
    }
  }

  let afterTokens = await countTokens(mutable)
  if (afterTokens <= targetTokens) {
    return { messages: mutable, changed, beforeTokens, afterTokens, targetTokens }
  }

  // Step 2: 压缩非受保护的旧 assistant tool_call 消息（不触碰受保护尾部消息的 reasoning_content）
  for (let i = 0; i < mutable.length; i += 1) {
    const msg = mutable[i]
    if (!msg || preserved.has(msg)) continue
    if (!isToolCallAssistantMessage(msg)) continue
    const raw = flattenForBudget(msg.content)
    const next = raw ? truncateText(raw, Math.max(80, Math.floor(genericContentChars / 2))) : '[工具调用记录已折叠]'
    const hadReasoning = Object.prototype.hasOwnProperty.call(msg, 'reasoning_content')
    const hadResponsesReplay = Object.prototype.hasOwnProperty.call(msg, 'responses_replay_items')
    if (next !== msg.content || hadReasoning || hadResponsesReplay) {
      msg.content = next
      if (hadReasoning) {
        delete msg.reasoning_content
      }
      if (hadResponsesReplay) {
        delete msg.responses_replay_items
      }
      changed = true
    }
  }

  afterTokens = await countTokens(mutable)
  if (afterTokens <= targetTokens) {
    return { messages: mutable, changed, beforeTokens, afterTokens, targetTokens }
  }

  // Step 3: 压缩其他非受保护的早期消息
  for (let i = 0; i < mutable.length; i += 1) {
    const msg = mutable[i]
    if (!msg || preserved.has(msg)) continue
    if (msg.role === 'tool') continue
    const raw = flattenForBudget(msg.content)
    const next = truncateText(raw, genericContentChars)
    if (next !== msg.content) {
      msg.content = next
      changed = true
    }
  }

  afterTokens = await countTokens(mutable)
  if (afterTokens <= targetTokens) {
    return { messages: mutable, changed, beforeTokens, afterTokens, targetTokens }
  }

  const dropGroupsOutside = async (protectedMessages: Set<any>) => {
    for (const group of groups) {
      if (afterTokens <= targetTokens) break
      if (group.some((msg) => protectedMessages.has(msg))) continue
      const start = mutable.indexOf(group[0])
      if (start === -1) continue
      mutable.splice(start, group.length)
      changed = true
      afterTokens = await countTokens(mutable)
    }
  }
  // Step 4: 先整组删除不受保护的历史消息。
  await dropGroupsOutside(preserved)

  if (afterTokens <= targetTokens) {
    return { messages: mutable, changed, beforeTokens, afterTokens, targetTokens }
  }

  // Step 5: 若所有非受保护消息已耗尽仍超限（例如尾部单条 tool 输出超大），
  // 仅摘要超长 tool 结果以保护 system、末条 user 与尾部 assistant 及其 reasoning_content
  for (let i = 0; i < mutable.length && afterTokens > targetTokens; i += 1) {
    const msg = mutable[i]
    if (!msg || msg.role !== 'tool') continue
    const raw = flattenForBudget(msg.content)
    if (raw.length <= toolContentChars) continue
    const next = buildToolSummary(raw, toolContentChars)
    if (next !== msg.content && next.length < raw.length) {
      msg.content = next
      changed = true
      afterTokens = await countTokens(mutable)
    }
  }

  // Step 6: 本轮完整回放仍塞不下时，从最早的组开始让出空间。
  await dropGroupsOutside(essential)

  return {
    messages: mutable,
    changed,
    beforeTokens,
    afterTokens,
    targetTokens,
  }
}
