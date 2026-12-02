import { TokenizerService } from '../tokenizer-service'

describe('TokenizerService', () => {
  test('uses encoder when available', async () => {
    const mockEncoder = { encode: (t: string) => Array.from({ length: t.length }, (_, i) => i) }
    const service = new TokenizerService({ encoderFactory: async () => mockEncoder })
    const tokens = await service.countTokens('abcd')
    expect(tokens).toBe(4)
  })

  test('falls back when encoder fails', async () => {
    const service = new TokenizerService({
      encoderFactory: async () => {
        throw new Error('boom')
      },
    })
    const tokens = await service.countTokens('abcd')
    // ascii: 4/4=1 token
    expect(tokens).toBe(1)
  })

  test('counts message and conversation tokens', async () => {
    const mockEncoder = { encode: (t: string) => Array.from({ length: t.length }, (_, i) => i) }
    const service = new TokenizerService({ encoderFactory: async () => mockEncoder })
    const msgTokens = await service.countMessageTokens('user', 'hi')
    expect(msgTokens).toBeGreaterThan(0)
    const convTokens = await service.countConversationTokens([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: 'hello' },
    ])
    expect(convTokens).toBeGreaterThan(msgTokens)
  })

  test('truncates messages based on max tokens', async () => {
    const mockEncoder = { encode: (t: string) => Array.from({ length: t.length }, (_, i) => i) }
    const service = new TokenizerService({ encoderFactory: async () => mockEncoder })
    const messages = [
      { role: 'user', content: 'short' },
      { role: 'assistant', content: 'response' },
      { role: 'user', content: 'another short message' },
    ]
    const truncated = await service.truncateMessages(messages, 40)
    expect(truncated.length).toBeGreaterThan(0)
    expect(truncated.length).toBeLessThanOrEqual(messages.length)
  })

  test('caches encoder promise, fixed role tokens, and bounded text tokens while skipping >32KB strings', async () => {
    let factoryCalls = 0
    const encodeCalls: string[] = []
    const mockEncoder = {
      encode: (t: string) => {
        encodeCalls.push(t)
        return Array.from({ length: t.length }, (_, i) => i)
      },
    }
    const service = new TokenizerService({
      encoderFactory: async () => {
        factoryCalls += 1
        return mockEncoder
      },
    })

    // Repeated text & repeated role hit caches
    await expect(service.countMessageTokens('user', 'hello cache')).resolves.toBe(4 + 11 + 4)
    await expect(service.countMessageTokens('user', 'hello cache')).resolves.toBe(4 + 11 + 4)
    expect(factoryCalls).toBe(1)
    expect(encodeCalls.filter((t) => t === 'hello cache')).toHaveLength(1)
    expect(encodeCalls.filter((t) => t === 'user')).toHaveLength(1)

    // Oversized text (>32KB) bypasses bounded LRU cache
    const huge = 'x'.repeat(32 * 1024 + 10)
    await service.countTokens(huge)
    await service.countTokens(huge)
    expect(encodeCalls.filter((t) => t === huge)).toHaveLength(2)

    // Bounded at 2048 entries: adding 2050 distinct short texts evicts the earliest entry
    for (let i = 0; i < 2050; i += 1) {
      await service.countTokens(`item-${i}`)
    }
    const beforeReCount = encodeCalls.length
    await service.countTokens('item-0')
    expect(encodeCalls.length).toBe(beforeReCount + 1)
  })
})
