import { aggregateUsageMetricTotals } from '../usage-metrics'

describe('aggregateUsageMetricTotals', () => {
  test('maps prisma _sum aggregate into totals without loading rows', () => {
    expect(
      aggregateUsageMetricTotals({
        promptTokens: 10,
        completionTokens: 20,
        totalTokens: 30,
        promptCacheHitTokens: 6,
        promptCacheMissTokens: 4,
      }),
    ).toEqual({
      prompt_tokens: 10,
      completion_tokens: 20,
      total_tokens: 30,
      prompt_cache_hit_tokens: 6,
      prompt_cache_miss_tokens: 4,
    })
  })

  test('treats null sums as zero', () => {
    expect(
      aggregateUsageMetricTotals({
        promptTokens: null,
        completionTokens: null,
        totalTokens: null,
        promptCacheHitTokens: null,
        promptCacheMissTokens: null,
      }),
    ).toEqual({
      prompt_tokens: 0,
      completion_tokens: 0,
      total_tokens: 0,
      prompt_cache_hit_tokens: 0,
      prompt_cache_miss_tokens: 0,
    })
  })
})
