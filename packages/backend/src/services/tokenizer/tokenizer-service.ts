import { createTtlCache } from '@aichat/shared'

export interface TokenEncoder {
  encode(text: string): number[]
}

export interface TokenizerDeps {
  encoderFactory?: () => Promise<TokenEncoder | null>
  now?: () => Date
}

const MAX_TEXT_TOKEN_CACHE_ENTRIES = 2048
const MAX_CACHED_TEXT_BYTES = 32 * 1024
const MAX_ROLE_CACHE_ENTRIES = 64

let defaultEncoderPromise: Promise<TokenEncoder | null> | null = null

const loadDefaultEncoder = (): Promise<TokenEncoder | null> => {
  if (!defaultEncoderPromise) {
    defaultEncoderPromise = import('gpt-tokenizer')
      .then((mod: any) =>
        typeof mod?.encode === 'function'
          ? ({ encode: mod.encode as (text: string) => number[] } satisfies TokenEncoder)
          : null,
      )
      .catch(() => null)
  }
  return defaultEncoderPromise
}

const isCacheableText = (text: string): boolean => {
  if (!text || text.length > MAX_CACHED_TEXT_BYTES) return false
  if (text.length <= Math.floor(MAX_CACHED_TEXT_BYTES / 3)) return true
  return Buffer.byteLength(text, 'utf8') <= MAX_CACHED_TEXT_BYTES
}

const countFallbackTokens = (text: string): number => {
  if (!text) return 0
  let ascii = 0
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) ascii++
  }
  const nonAscii = text.length - ascii
  const asciiTokens = Math.ceil(ascii / 4)
  return asciiTokens + nonAscii
}

export class TokenizerService {
  private encoderFactory?: () => Promise<TokenEncoder | null>
  private encoderPromise: Promise<TokenEncoder | null> | null = null
  private roleTokenCache = new Map<string, number>()
  private textTokenCache = createTtlCache<string, number>({
    ttlMs: Number.POSITIVE_INFINITY,
    maxEntries: MAX_TEXT_TOKEN_CACHE_ENTRIES,
  })

  constructor(deps: TokenizerDeps = {}) {
    this.encoderFactory = deps.encoderFactory
  }

  private getEncoder(): Promise<TokenEncoder | null> {
    if (!this.encoderFactory) {
      return loadDefaultEncoder()
    }
    if (!this.encoderPromise) {
      this.encoderPromise = Promise.resolve()
        .then(() => this.encoderFactory!())
        .catch(() => null)
    }
    return this.encoderPromise
  }

  async countTokens(text: string): Promise<number> {
    if (!text) return 0
    const cacheable = isCacheableText(text)
    if (cacheable) {
      const cached = this.textTokenCache.get(text)
      if (cached !== undefined) {
        return cached
      }
    }

    let tokens: number
    try {
      const encoder = await this.getEncoder()
      tokens = encoder ? encoder.encode(text).length : countFallbackTokens(text)
    } catch {
      tokens = countFallbackTokens(text)
    }

    if (cacheable) {
      this.textTokenCache.set(text, tokens)
    }
    return tokens
  }

  private async countRoleTokens(role: string): Promise<number> {
    if (!role) return 0
    const cached = this.roleTokenCache.get(role)
    if (cached !== undefined) {
      return cached
    }
    const tokens = await this.countTokens(role)
    if (role.length <= 64 && this.roleTokenCache.size < MAX_ROLE_CACHE_ENTRIES) {
      this.roleTokenCache.set(role, tokens)
    }
    return tokens
  }

  async countMessageTokens(role: string, content: string): Promise<number> {
    const baseTokens = 4
    const contentTokens = await this.countTokens(content)
    const roleTokens = await this.countRoleTokens(role)
    return baseTokens + contentTokens + roleTokens
  }

  async countConversationTokens(messages: Array<{ role: string; content: string }>): Promise<number> {
    let totalTokens = 3
    for (const message of messages) {
      totalTokens += await this.countMessageTokens(message.role, message.content)
    }
    return totalTokens
  }

  async truncateMessages(
    messages: Array<{ role: string; content: string }>,
    maxTokens: number,
  ): Promise<Array<{ role: string; content: string }>> {
    if (messages.length === 0) return messages
    let reversedMessages = [...messages].reverse()
    let accumulatedTokens = 3
    const included: typeof messages = []
    for (const message of reversedMessages) {
      const messageTokens = await this.countMessageTokens(message.role, message.content)
      if (accumulatedTokens + messageTokens <= maxTokens) {
        accumulatedTokens += messageTokens
        included.unshift(message)
      } else {
        break
      }
    }
    return included
  }
}
