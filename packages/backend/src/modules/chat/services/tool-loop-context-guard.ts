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

const getToolCallIds = (msg: any): string[] => {
  if (!Array.isArray(msg?.tool_calls)) return []
  const ids: string[] = []
  for (const call of msg.tool_calls) {
    const id = typeof call?.id === 'string' ? call.id.trim() : ''
    if (id) ids.push(id)
  }
  return ids
}

const isToolResultMessage = (msg: any): boolean =>
  msg?.role === 'tool' || (msg?.role === 'function' && typeof msg?.name === 'string')

const expandPreservedToolGroups = (messages: any[], preserved: Set<any>): void => {
  // 找出每个 assistant tool_calls 消息及其对应的 tool 结果在数组中的索引集合
  const groups: Array<{ assistantIndices: number[]; resultIndices: number[]; messages: any[] }> = []
  let i = 0
  while (i < messages.length) {
    const msg = messages[i]
    if (isToolCallAssistantMessage(msg) && Array.isArray(msg?.tool_calls)) {
      const ids = new Set(getToolCallIds(msg))
      const assistantIndices = [i]
      const resultIndices: number[] = []
      const groupMessages = [msg]
      let j = i + 1
      while (j < messages.length && isToolResultMessage(messages[j])) {
        const toolId = typeof messages[j]?.tool_call_id === 'string' ? messages[j].tool_call_id.trim() : ''
        if (ids.size === 0 || !toolId || ids.has(toolId)) {
          resultIndices.push(j)
          groupMessages.push(messages[j])
        }
        j += 1
      }
      groups.push({ assistantIndices, resultIndices, messages: groupMessages })
      i = j
      continue
    }
    if (isToolCallAssistantMessage(msg) && msg?.function_call) {
      // 旧版 functions 协议：连续 assistant(function_call) + function 成组
      const groupIndices = [i]
      const groupMessages = [msg]
      let j = i + 1
      while (j < messages.length && (isToolCallAssistantMessage(messages[j]) || messages[j]?.role === 'function')) {
        groupIndices.push(j)
        groupMessages.push(messages[j])
        j += 1
      }
      groups.push({ assistantIndices: groupIndices, resultIndices: [], messages: groupMessages })
      i = j
      continue
    }
    i += 1
  }

  for (const group of groups) {
    const hasPreserved = group.messages.some((item) => preserved.has(item))
    if (!hasPreserved) continue
    for (const item of group.messages) preserved.add(item)
  }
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

  const preserved = new Set<any>()
  for (const msg of mutable) {
    if (msg?.role !== 'system') break
    preserved.add(msg)
  }
  for (let i = Math.max(0, mutable.length - tailProtect); i < mutable.length; i += 1) {
    preserved.add(mutable[i])
  }
  for (let i = mutable.length - 1; i >= 0; i -= 1) {
    if (mutable[i]?.role === 'user') {
      // 保护当前用户轮次后的全部工具调用链：并行工具调用与思考模式需要完整回放
      for (let j = i; j < mutable.length; j += 1) preserved.add(mutable[j])
      break
    }
  }
  // 原子扩展 tool_calls / tool 组：避免拆散并行工具调用或留下孤立 tool 消息
  expandPreservedToolGroups(mutable, preserved)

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
    const hadResponsesReasoning = Object.prototype.hasOwnProperty.call(msg, 'responses_reasoning_items')
    if (next !== msg.content || hadReasoning || hadResponsesReasoning) {
      msg.content = next
      if (hadReasoning) {
        delete msg.reasoning_content
      }
      if (hadResponsesReasoning) {
        delete msg.responses_reasoning_items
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

  // Step 4: 仍超限时删除最早的可移除非受保护消息（保留系统前缀 + 末尾关键轮次）
  // 按原子工具组删除：整组 assistant(tool_calls) + 对应 tool 结果一起移除，避免协议不配对
  while (afterTokens > targetTokens) {
    const removableIndex = mutable.findIndex((msg) => !preserved.has(msg))
    if (removableIndex < 0) break
    const target = mutable[removableIndex]
    if (isToolCallAssistantMessage(target) && Array.isArray(target?.tool_calls)) {
      const ids = new Set(getToolCallIds(target))
      let end = removableIndex + 1
      while (end < mutable.length && isToolResultMessage(mutable[end])) {
        const toolId = typeof mutable[end]?.tool_call_id === 'string' ? mutable[end].tool_call_id.trim() : ''
        if (ids.size > 0 && toolId && !ids.has(toolId)) break
        if (preserved.has(mutable[end])) break
        end += 1
      }
      mutable.splice(removableIndex, end - removableIndex)
    } else if (isToolResultMessage(target)) {
      // 若前面紧跟同组 assistant，则整组（assistant + 全部对应 tool 结果）一起删除；否则只删孤立的 tool 消息
      let groupStart = removableIndex
      while (groupStart > 0 && isToolResultMessage(mutable[groupStart - 1]) && !preserved.has(mutable[groupStart - 1])) {
        groupStart -= 1
      }
      let groupEnd = removableIndex + 1
      const ownerIndex = groupStart > 0 && isToolCallAssistantMessage(mutable[groupStart - 1]) && !preserved.has(mutable[groupStart - 1])
        ? groupStart - 1
        : -1
      if (ownerIndex >= 0) {
        groupStart = ownerIndex
        const ids = new Set(getToolCallIds(mutable[ownerIndex]))
        while (groupEnd < mutable.length && isToolResultMessage(mutable[groupEnd])) {
          if (preserved.has(mutable[groupEnd])) break
          const toolId = typeof mutable[groupEnd]?.tool_call_id === 'string' ? mutable[groupEnd].tool_call_id.trim() : ''
          if (ids.size > 0 && toolId && !ids.has(toolId)) break
          groupEnd += 1
        }
      }
      mutable.splice(groupStart, groupEnd - groupStart)
    } else {
      mutable.splice(removableIndex, 1)
    }
    changed = true
    afterTokens = await countTokens(mutable)
  }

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

  return {
    messages: mutable,
    changed,
    beforeTokens,
    afterTokens,
    targetTokens,
  }
}
