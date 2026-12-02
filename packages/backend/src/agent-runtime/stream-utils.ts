/**
 * Chat 流式链路纯函数工具。
 *
 * 收敛历史重复实现：
 * - usage token 归一化（chat-stream-use-case.ts 3 处内联 + battle-executor.ts buildUsage）
 * - agentMaxToolIterations 解析（chat-stream-use-case.ts 内联 + battle-executor.ts resolveMaxToolIterations）
 * - 搜索 scope 白名单（统一引用 @aichat/shared/web-search-contract 权威声明）
 */
import type { UsageStats } from '@aichat/shared/chat-stream-contract'
import { isWebSearchScope } from '@aichat/shared/web-search-contract'
import { extractCacheMetrics, readUsageNumbers } from './usage-numbers'

/** 规范化 scope：仅接受共享契约内取值，非法值返回 undefined（与适配层默认 'webpage' 策略相区分） */
export const sanitizeScope = (scope?: string): string | undefined => {
  if (!scope) return undefined
  const normalized = scope.trim().toLowerCase()
  return isWebSearchScope(normalized) ? normalized : undefined
}

/** 解析 agent 最大工具迭代次数（0=无限，1-20=硬限制，默认 4） */
export const resolveMaxToolIterations = (sysMap: Record<string, string>): number => {
  const raw = sysMap.agent_max_tool_iterations || process.env.AGENT_MAX_TOOL_ITERATIONS || '4'
  const parsed = Number.parseInt(String(raw), 10)
  if (Number.isFinite(parsed) && parsed >= 0) {
    if (parsed === 0) {
      return Number.POSITIVE_INFINITY
    }
    return Math.min(20, parsed)
  }
  return 4
}

export interface ExtractedUsageNumbers {
  prompt: number
  completion: number
  total: number
  cacheHit: number
  cacheMiss: number
  cacheCreation?: number
}

/**
 * 从厂商 usage 载荷归一化 token 数与缓存命中指标。
 * 兼容 OpenAI Chat/Responses、DeepSeek、Anthropic、Gemini。
 */
export const extractUsageNumbers = (u: any): ExtractedUsageNumbers => {
  const parsed = readUsageNumbers(u)
  if (!parsed) {
    return { prompt: 0, completion: 0, total: 0, cacheHit: 0, cacheMiss: 0 }
  }
  return parsed
}

export interface BuildUsageContext {
  promptTokens: number
  contextLimit: number
  contextRemaining: number
}

/**
 * 将厂商 usage 载荷归一化为 UsageStats（含上下文与缓存命中统计）。
 * 供 battle 执行器与 chat 流式/非流式尾部统计共用。
 */
export const buildUsage = (
  json: any,
  context: BuildUsageContext,
): UsageStats => {
  const u = json?.usage || {}
  const parsed = readUsageNumbers(u)
  const promptTokens =
    parsed && (parsed.prompt > 0 || u?.prompt_tokens != null || u?.input_tokens != null || u?.promptTokenCount != null)
      ? parsed.prompt
      : context.promptTokens
  const completionTokens = parsed?.completion ?? 0
  const totalTokens =
    parsed && parsed.total > 0
      ? parsed.total
      : promptTokens + completionTokens
  const cacheMetrics = extractCacheMetrics(u)
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: totalTokens,
    context_limit: context.contextLimit,
    context_remaining: context.contextRemaining,
    ...cacheMetrics,
  }
}
