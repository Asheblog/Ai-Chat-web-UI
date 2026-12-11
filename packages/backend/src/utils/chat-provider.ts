import type { ProviderType } from './providers'
import { convertOpenAIReasoningPayload, supportsSseStreaming } from './providers'
import { convertChatCompletionsRequestToResponses } from './openai-responses'
import { convertChatCompletionsRequestToAnthropic } from './anthropic'

export type ProviderStreamMode = 'sse' | 'json'

export function flattenMessageContent(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((part: any) => {
      if (part?.type === 'text') return part.text
      if (part?.type === 'image_url') return `[image:${part.image_url?.url}]`
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

type GoogleGenaiPart =
  | { text: string }
  | { inlineData: { mimeType: string; data: string } }

export function readGoogleGenaiCandidate(json: any) {
  const candidate = json?.candidates?.[0]
  const parts = candidate?.content?.parts
  let text = ''
  let reasoning = ''
  if (Array.isArray(parts)) {
    for (const part of parts) {
      if (typeof part?.text !== 'string') continue
      if (part.thought === true) reasoning += part.text
      else text += part.text
    }
  }
  return { text, reasoning, finishReason: candidate?.finishReason, usage: json?.usageMetadata }
}

/**
 * 内部 Chat Completions 内容 -> Gemini generateContent parts。
 *
 * 之前这里把多模态内容整体 flatten 成字符串，等于告诉模型「这里有一张图」但没给图，
 * 多轮历史图片与带图首轮在 google_genai 上都会失明。base64 data URL 走 inlineData，
 * 非 data URL 仍降级为文字引用（Gemini 不支持任意远端 URL 直传）。
 */
function toGoogleGenaiParts(content: unknown): GoogleGenaiPart[] {
  if (typeof content === 'string') return [{ text: content }]
  if (!Array.isArray(content)) return [{ text: '' }]

  const parts: GoogleGenaiPart[] = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text') {
      if (typeof part.text === 'string' && part.text) parts.push({ text: part.text })
      continue
    }
    if (part.type === 'image_url') {
      const url = part?.image_url?.url
      if (typeof url !== 'string' || !url) continue
      const dataUrl = /^data:([^;]+);base64,([\s\S]*)$/.exec(url)
      if (dataUrl) {
        parts.push({
          inlineData: { mimeType: dataUrl[1], data: dataUrl[2] },
        })
      } else {
        parts.push({ text: `[image:${url}]` })
      }
    }
  }

  if (parts.length === 0) return [{ text: '' }]
  return parts
}

export function buildChatProviderRequest(params: {
  provider: ProviderType
  baseUrl: string
  rawModelId: string
  body: any
  stream?: boolean
}): { url: string; body: any; streamMode: ProviderStreamMode } {
  const baseUrl = (params.baseUrl || '').replace(/\/+$/, '')
  const stream =
    typeof params.stream === 'boolean' ? params.stream : Boolean(params.body?.stream)
  const streamMode: ProviderStreamMode =
    supportsSseStreaming(params.provider) && stream ? 'sse' : 'json'

  const basePayload = convertOpenAIReasoningPayload({
    ...params.body,
    model: params.rawModelId,
    stream,
  })

  if (params.provider === 'openai') {
    return {
      url: `${baseUrl}/chat/completions`,
      body: basePayload,
      streamMode,
    }
  }

  if (params.provider === 'openai_responses') {
    return {
      url: `${baseUrl}/responses`,
      body: convertChatCompletionsRequestToResponses(basePayload),
      streamMode,
    }
  }

  if (params.provider === 'anthropic') {
    return {
      url: `${baseUrl}/messages`,
      body: convertChatCompletionsRequestToAnthropic(basePayload),
      streamMode,
    }
  }

  if (params.provider === 'google_genai') {
    const endpoint = stream ? ':streamGenerateContent?alt=sse' : ':generateContent'
    const systemParts: Array<{ text: string }> = []
    const contents: Array<{ role: 'user' | 'model'; parts: GoogleGenaiPart[] }> = []
    for (const { role, content } of params.body?.messages ?? []) {
      if (role === 'system' || role === 'developer') {
        const text = flattenMessageContent(content)
        if (text) systemParts.push({ text })
      } else if (role === 'user' || role === 'assistant') {
        contents.push({ role: role === 'assistant' ? 'model' : 'user', parts: toGoogleGenaiParts(content) })
      }
    }
    return {
      url: `${baseUrl}/models/${encodeURIComponent(params.rawModelId)}${endpoint}`,
      body: {
        contents,
        ...(systemParts.length ? { systemInstruction: { parts: systemParts } } : {}),
        generationConfig: {
          temperature: params.body?.temperature,
          topP: params.body?.top_p,
          maxOutputTokens: params.body?.max_tokens || params.body?.max_output_tokens,
        },
      },
      streamMode: stream ? 'sse' : 'json',
    }
  }

  throw new Error(`Unsupported provider: ${params.provider}`)
}
