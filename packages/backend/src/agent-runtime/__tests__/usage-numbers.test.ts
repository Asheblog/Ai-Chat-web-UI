import {
  addUsageNumbers,
  extractCacheMetrics,
  isUsageNumbersNonZero,
  normalizeProviderUsagePayload,
  readUsageNumbers,
} from '../usage-numbers'

describe('readUsageNumbers', () => {
  it('returns null when the provider returned no usage at all', () => {
    expect(readUsageNumbers(undefined)).toBeNull()
    expect(readUsageNumbers(null)).toBeNull()
    expect(readUsageNumbers('nope')).toBeNull()
    expect(readUsageNumbers({})).toBeNull()
  })

  it('keeps explicit zero usage distinct from a missing usage', () => {
    const zeros = readUsageNumbers({ prompt_tokens: 0, completion_tokens: 0 })

    expect(zeros).toEqual({ prompt: 0, completion: 0, total: 0, cacheHit: 0, cacheMiss: 0 })
    expect(isUsageNumbersNonZero(zeros)).toBe(false)
    expect(readUsageNumbers({})).toBeNull()
  })

  it('reads responses-style usage field names', () => {
    expect(readUsageNumbers({ input_tokens: 12, output_tokens: 5 })).toMatchObject({
      prompt: 12,
      completion: 5,
      total: 17,
    })
  })

  it('accepts numeric strings from gateways but still distinguishes a missing field', () => {
    expect(readUsageNumbers({ prompt_tokens: '12', completion_tokens: '5' })).toMatchObject({
      prompt: 12,
      completion: 5,
      total: 17,
    })
    expect(readUsageNumbers({ prompt_tokens: null, completion_tokens: undefined })).toBeNull()
  })

  it('keeps cache hit and miss counters', () => {
    expect(
      readUsageNumbers({
        prompt_tokens: 100,
        completion_tokens: 20,
        prompt_cache_hit_tokens: 60,
        prompt_cache_miss_tokens: 40,
      }),
    ).toEqual({ prompt: 100, completion: 20, total: 120, cacheHit: 60, cacheMiss: 40 })
  })

  it('extracts OpenAI Chat prompt_tokens_details.cached_tokens and computes cacheMiss', () => {
    const raw = {
      prompt_tokens: 200,
      completion_tokens: 40,
      total_tokens: 240,
      prompt_tokens_details: { cached_tokens: 120 },
    }
    expect(readUsageNumbers(raw)).toEqual({
      prompt: 200,
      completion: 40,
      total: 240,
      cacheHit: 120,
      cacheMiss: 80,
    })
    expect(extractCacheMetrics(raw)).toEqual({
      prompt_cache_hit_tokens: 120,
      prompt_cache_miss_tokens: 80,
      cached_tokens: 120,
    })
  })

  it('extracts OpenAI Responses input_tokens_details.cached_tokens and computes cacheMiss', () => {
    const raw = {
      input_tokens: 300,
      output_tokens: 50,
      input_tokens_details: { cached_tokens: 180 },
    }
    expect(readUsageNumbers(raw)).toEqual({
      prompt: 300,
      completion: 50,
      total: 350,
      cacheHit: 180,
      cacheMiss: 120,
    })
    expect(extractCacheMetrics(raw)).toEqual({
      prompt_cache_hit_tokens: 180,
      prompt_cache_miss_tokens: 120,
      cached_tokens: 180,
    })
  })

  it('extracts Anthropic cache_read_input_tokens and cache_creation_input_tokens for both raw and converted payloads', () => {
    const rawAnthropic = {
      input_tokens: 10,
      output_tokens: 15,
      cache_read_input_tokens: 70,
      cache_creation_input_tokens: 20,
    }
    expect(readUsageNumbers(rawAnthropic)).toEqual({
      prompt: 100,
      completion: 15,
      total: 115,
      cacheHit: 70,
      cacheMiss: 30,
      cacheCreation: 20,
    })
    expect(extractCacheMetrics(rawAnthropic)).toEqual({
      prompt_cache_hit_tokens: 70,
      prompt_cache_miss_tokens: 30,
      cached_tokens: 70,
      cache_read_input_tokens: 70,
      cache_creation_input_tokens: 20,
    })

    const convertedAnthropic = {
      prompt_tokens: 100,
      completion_tokens: 15,
      total_tokens: 115,
      prompt_tokens_details: { cached_tokens: 70 },
      cache_read_input_tokens: 70,
      cache_creation_input_tokens: 20,
    }
    expect(readUsageNumbers(convertedAnthropic)).toEqual({
      prompt: 100,
      completion: 15,
      total: 115,
      cacheHit: 70,
      cacheMiss: 30,
      cacheCreation: 20,
    })
  })

  it('extracts Gemini cachedContentTokenCount and computes cacheMiss', () => {
    const gemini = {
      promptTokenCount: 500,
      candidatesTokenCount: 60,
      totalTokenCount: 560,
      cachedContentTokenCount: 400,
    }
    expect(readUsageNumbers(gemini)).toEqual({
      prompt: 500,
      completion: 60,
      total: 560,
      cacheHit: 400,
      cacheMiss: 100,
    })
    expect(normalizeProviderUsagePayload(gemini)).toMatchObject({
      prompt_tokens: 500,
      completion_tokens: 60,
      total_tokens: 560,
      prompt_cache_hit_tokens: 400,
      prompt_cache_miss_tokens: 100,
      cached_tokens: 400,
    })
  })
})

describe('addUsageNumbers', () => {
  it('accumulates round totals once per round', () => {
    const first = addUsageNumbers(null, { prompt: 10, completion: 2, total: 12, cacheHit: 0, cacheMiss: 0 })
    const second = addUsageNumbers(first, { prompt: 20, completion: 3, total: 23, cacheHit: 5, cacheMiss: 1 })

    expect(second).toEqual({ prompt: 30, completion: 5, total: 35, cacheHit: 5, cacheMiss: 1 })
  })

  it('ignores rounds without usage instead of counting them as zero', () => {
    const first = addUsageNumbers(null, { prompt: 10, completion: 2, total: 12, cacheHit: 0, cacheMiss: 0 })
    expect(addUsageNumbers(first, null)).toEqual(first)
    expect(addUsageNumbers(null, null)).toBeNull()
  })
})
