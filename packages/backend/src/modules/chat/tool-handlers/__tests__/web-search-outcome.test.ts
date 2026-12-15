jest.mock('../../../../utils/remote-image-reader', () => ({
  readRemoteImages: jest.fn(),
}))

import { WebSearchToolHandler } from '../web-search-handler'
import {
  EngineBackoffRegistry,
  buildEngineBackoffKey,
  getEngineBackoff,
  resetWebSearchBackoff,
} from '../web-search-backoff'
import { clearSearchEvidenceStore } from '../web-search-evidence-store'
import { mapReadFailureKind, mapReadFailureProjection } from '../web-search-outcome'
import { RETRYABLE_WEB_SEARCH_FAILURE_KINDS } from '../../../../utils/web-search'

const urlReaderModule = require('../../../../utils/url-reader')
const imageReaderModule = require('../../../../utils/remote-image-reader')

const createConfig = (overrides: Record<string, unknown> = {}) => ({
  enabled: true,
  engines: ['tavily'],
  apiKeys: { tavily: 'tv-key' },
  resultLimit: 5,
  domains: [],
  scope: 'webpage',
  autoReadAfterSearch: true,
  autoReadTopK: 0,
  parallelMaxEngines: 1,
  autoBilingualMode: 'off',
  ...overrides,
})

const createContext = (overrides: Record<string, unknown> = {}) => ({
  sessionId: 1,
  actorIdentifier: 'user:test',
  actorUserId: 1,
  messageId: 10,
  connectionId: 100,
  emitReasoning: jest.fn(),
  sendToolEvent: jest.fn(),
  ...overrides,
})

const jsonResponse = (body: unknown, init: ResponseInit = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
    ...init,
  })

const tavilyBody = (results: unknown[]) => jsonResponse({ results })
const braveBody = (results: unknown[]) => jsonResponse({ web: { results } })

/** 模拟真实 fetch：请求被中止时以 AbortError 拒绝，用于验证取消与子任务超时。 */
const abortableFetch = (handler: (input: any, init?: RequestInit) => Response | Promise<Response>) =>
  jest.fn((input: any, init?: RequestInit) => new Promise<Response>((resolve, reject) => {
    const signal = init?.signal
    const fail = () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))
    if (signal?.aborted) return fail()
    signal?.addEventListener('abort', fail, { once: true })
    Promise.resolve(handler(input, init)).then((response) => {
      if (signal?.aborted) return
      resolve(response)
    }, reject)
  }))

const hangingFetch = () =>
  jest.fn((_input: any, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal
    const fail = () => reject(Object.assign(new Error('This operation was aborted'), { name: 'AbortError' }))
    if (signal?.aborted) return fail()
    signal?.addEventListener('abort', fail, { once: true })
  }))

const runSearch = async (
  handler: WebSearchToolHandler,
  args: Record<string, unknown>,
  context: Record<string, unknown>,
  callId = 'call_search',
) => {
  const result = await handler.handle(
    { id: callId, function: { name: 'web_search', arguments: '{}' } },
    args,
    context as any,
  )
  return { result, payload: JSON.parse(String(result.message.content)) }
}

describe('web_search retrievalOutcome', () => {
  const originalFetch = global.fetch

  beforeEach(() => {
    resetWebSearchBackoff()
    clearSearchEvidenceStore()
  })

  afterEach(() => {
    global.fetch = originalFetch
    jest.restoreAllMocks()
  })

  test('全失败与成功零条必须可区分：failed/all_sources_failed 且可重试', async () => {
    global.fetch = jest.fn(async () => new Response('upstream error', { status: 500 })) as any

    const { payload } = await runSearch(
      new WebSearchToolHandler(createConfig() as any),
      { query: 'q' },
      createContext(),
    )

    expect(payload.error).toBeUndefined()
    expect(payload.retrievalOutcome).toMatchObject({
      status: 'failed',
      reason: 'all_sources_failed',
      retryable: true,
      degraded: true,
    })
    expect(payload.retrievalOutcome.search).toMatchObject({
      attempted: 1,
      succeeded: 0,
      failed: 1,
      empty: 0,
      exhaustion: 'all_failed',
    })
    expect(payload.retrievalOutcome.engines).toEqual([
      expect.objectContaining({
        engine: 'tavily',
        state: 'error',
        failureKind: 'upstream_error',
        httpStatus: 500,
      }),
    ])
    expect(payload.evidenceSummary).toMatchObject({ results: 0, read: 0, readFailed: 0, failures: [] })
    expect(payload.summary).toContain('失败')
  })

  test('上游成功但零条：empty/no_results 且不可重试', async () => {
    global.fetch = jest.fn(async () => tavilyBody([])) as any

    const { payload } = await runSearch(
      new WebSearchToolHandler(createConfig() as any),
      { query: 'q' },
      createContext(),
    )

    expect(payload.retrievalOutcome).toMatchObject({
      status: 'empty',
      reason: 'no_results',
      retryable: false,
      degraded: false,
    })
    expect(payload.retrievalOutcome.search).toMatchObject({ succeeded: 1, failed: 0, empty: 1 })
    expect(payload.retrievalOutcome.engines).toEqual([
      expect.objectContaining({ engine: 'tavily', state: 'ok' }),
    ])
    expect(payload.hits).toEqual([])
  })

  test('取消不包装成工具错误，且不再发起升级请求', async () => {
    const fetchMock = hangingFetch()
    global.fetch = fetchMock as any
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 30)

    const { payload } = await runSearch(
      new WebSearchToolHandler(
        createConfig({ engines: ['tavily', 'exa'], apiKeys: { tavily: 'tv-key', exa: 'ex-key' }, parallelMaxEngines: 2 }) as any,
      ),
      { query: 'q' },
      createContext({ requestSignal: controller.signal }),
      'call_cancel',
    )

    expect(payload.error).toBeUndefined()
    expect(payload.retrievalOutcome).toMatchObject({
      status: 'cancelled',
      reason: 'request_cancelled',
      cancellation: { requested: true, source: 'request' },
    })
    expect(payload.retrievalOutcome.engines.every((item: any) => item.state === 'cancelled')).toBe(true)
    const callsAfterAbort = fetchMock.mock.calls.length
    expect(callsAfterAbort).toBeLessThanOrEqual(2)
    await new Promise((resolve) => setTimeout(resolve, 30))
    expect(fetchMock).toHaveBeenCalledTimes(callsAfterAbort)
  })

  test('子任务超时：timeout/all_sources_timed_out', async () => {
    global.fetch = hangingFetch() as any

    const { payload } = await runSearch(
      new WebSearchToolHandler(createConfig({ parallelTimeoutMs: 1000 }) as any),
      { query: 'q' },
      createContext(),
    )

    expect(payload.retrievalOutcome).toMatchObject({
      status: 'timeout',
      reason: 'all_sources_timed_out',
      retryable: true,
    })
    expect(payload.retrievalOutcome.search).toMatchObject({ timedOut: 1, cancelled: 0 })
    expect(payload.retrievalOutcome.engines).toEqual([
      expect.objectContaining({ engine: 'tavily', state: 'timed_out', failureKind: 'timeout' }),
    ])
  })

  test('部分来源失败仍交付结果：partial/partial_results 且标记降级', async () => {
    global.fetch = jest.fn(async (input: any) => {
      if (String(input).includes('tavily')) return new Response('boom', { status: 500 })
      return braveBody([{ title: 'Brave hit', url: 'https://news.example.com/b', description: 'd' }])
    }) as any

    const { payload } = await runSearch(
      new WebSearchToolHandler(
        createConfig({
          engines: ['tavily', 'brave'],
          apiKeys: { tavily: 'tv-key', brave: 'br-key' },
          parallelMaxEngines: 2,
        }) as any,
      ),
      { query: 'OpenAI release notes' },
      createContext(),
    )

    expect(payload.retrievalOutcome).toMatchObject({
      status: 'partial',
      reason: 'partial_results',
      retryable: true,
      degraded: true,
    })
    expect(payload.retrievalOutcome.search).toMatchObject({ succeeded: 1, failed: 1 })
    expect(payload.hits).toHaveLength(1)
    expect(payload.retrievalOutcome.engines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ engine: 'tavily', state: 'error' }),
        expect.objectContaining({ engine: 'brave', state: 'ok' }),
      ]),
    )
  })

  test('429 保留 Retry-After 提示但不推断配额或账户成因', async () => {
    global.fetch = jest.fn(async () =>
      new Response('rate limited', { status: 429, headers: { 'retry-after': '3' } })) as any

    const { payload } = await runSearch(
      new WebSearchToolHandler(createConfig() as any),
      { query: 'q' },
      createContext(),
    )

    expect(payload.retrievalOutcome.retryable).toBe(true)
    expect(payload.retrievalOutcome.retryAfterMs).toBe(3000)
    expect(payload.retrievalOutcome.engines[0]).toMatchObject({
      engine: 'tavily',
      state: 'error',
      failureKind: 'rate_limited',
      httpStatus: 429,
      retryAfterMs: 3000,
    })
    const engineText = JSON.stringify(payload.retrievalOutcome.engines)
    expect(engineText).not.toMatch(/quota|billing|account|余额|配额/i)
  })

  test('持续失败按凭据身份隔离退避，可用引擎继续服务', async () => {
    const failingFetch = jest.fn(async () => new Response('boom', { status: 500 }))
    global.fetch = failingFetch as any
    const failingConfig = createConfig()

    for (const callId of ['call_fail_1', 'call_fail_2']) {
      await runSearch(new WebSearchToolHandler(failingConfig as any), { query: 'q' }, createContext(), callId)
    }

    const mixedFetch = jest.fn(async (input: any) => {
      if (String(input).includes('tavily')) return new Response('boom', { status: 500 })
      return braveBody([{ title: 'Brave hit', url: 'https://news.example.com/b', description: 'd' }])
    })
    global.fetch = mixedFetch as any

    const { payload } = await runSearch(
      new WebSearchToolHandler(
        createConfig({
          engines: ['tavily', 'brave'],
          apiKeys: { tavily: 'tv-key', brave: 'br-key' },
          parallelMaxEngines: 2,
        }) as any,
      ),
      { query: 'OpenAI release notes' },
      createContext(),
      'call_mixed',
    )

    expect(mixedFetch.mock.calls.every(([input]) => String(input).includes('brave'))).toBe(true)
    expect(payload.retrievalOutcome.search.skippedBackoff).toBeGreaterThanOrEqual(1)
    expect(payload.retrievalOutcome.engines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ engine: 'tavily', state: 'skipped_backoff' }),
      ]),
    )
    expect(payload.hits).toHaveLength(1)

    // 同一引擎换了一份轮换后的凭据：属于不同身份，不继承退避
    const rotatedFetch = jest.fn(async (input: any) => {
      if (String(input).includes('tavily')) return tavilyBody([{ title: 'T', url: 'https://example.com/t', content: 'c' }])
      return braveBody([])
    })
    global.fetch = rotatedFetch as any
    const rotated = await runSearch(
      new WebSearchToolHandler(
        createConfig({
          engines: ['tavily', 'brave'],
          apiKeys: { tavily: 'tv-key-rotated', brave: 'br-key' },
          parallelMaxEngines: 2,
        }) as any,
      ),
      { query: 'OpenAI release notes' },
      createContext(),
      'call_rotated',
    )
    expect(rotatedFetch.mock.calls.some(([input]) => String(input).includes('tavily'))).toBe(true)
    expect(rotated.payload.retrievalOutcome.search.skippedBackoff).toBe(0)
  })

  test('全部引擎冷却时仍允许一次探测，不把整轮硬判失败', async () => {
    global.fetch = jest.fn(async () => new Response('boom', { status: 500 })) as any
    const config = createConfig()
    for (const callId of ['call_cool_1', 'call_cool_2']) {
      await runSearch(new WebSearchToolHandler(config as any), { query: 'q' }, createContext(), callId)
    }

    const probeFetch = jest.fn(async () => new Response('boom', { status: 500 }))
    global.fetch = probeFetch as any
    const { payload } = await runSearch(
      new WebSearchToolHandler(config as any),
      { query: 'q' },
      createContext(),
      'call_probe',
    )

    expect(probeFetch).toHaveBeenCalledTimes(1)
    expect(payload.retrievalOutcome.search.exhaustion).toBe('all_cooling_down')
    expect(payload.retrievalOutcome.engines[0].state).not.toBe('skipped_backoff')
  })

  test('取消优先于退避探测：已取消的请求不触发任何引擎调用', async () => {
    global.fetch = jest.fn(async () => new Response('boom', { status: 500 })) as any
    const config = createConfig()
    for (const callId of ['call_cancel_1', 'call_cancel_2']) {
      await runSearch(new WebSearchToolHandler(config as any), { query: 'q' }, createContext(), callId)
    }

    const probeFetch = jest.fn()
    global.fetch = probeFetch as any
    const controller = new AbortController()
    controller.abort()
    const context = createContext({ requestSignal: controller.signal })
    const { payload } = await runSearch(
      new WebSearchToolHandler(config as any),
      { query: 'q' },
      context,
      'call_cancelled_probe',
    )

    expect(probeFetch).not.toHaveBeenCalled()
    expect(payload.retrievalOutcome.status).toBe('cancelled')
    // 全部冷却的取消支路也必须发布父 result 事件，否则前端只会看到「开始」没有结论
    const events = (context.sendToolEvent as any).mock.calls.map(([event]: any[]) => event)
    const resultEvents = events.filter((event: any) => event.stage === 'result')
    expect(resultEvents).toHaveLength(1)
    expect(resultEvents[0]).toMatchObject({ stage: 'result', details: { cancelled: true } })
    expect(resultEvents[0].details.retrievalOutcome.status).toBe('cancelled')
    expect(resultEvents[0].details.evidenceSummary).toMatchObject({ source: 'search', read: 0 })
    expect(payload.error).toBeUndefined()
  })

  test('进入引擎前取消也只发布一条父 result 事件，不发起任何请求', async () => {
    const fetchMock = jest.fn()
    global.fetch = fetchMock as any
    const controller = new AbortController()
    controller.abort()
    const context = createContext({ requestSignal: controller.signal })

    const { payload } = await runSearch(
      new WebSearchToolHandler(createConfig() as any),
      { query: 'q' },
      context,
      'call_cancelled_early',
    )

    const events = (context.sendToolEvent as any).mock.calls.map(([event]: any[]) => event)
    expect(events.filter((event: any) => event.stage === 'result')).toHaveLength(1)
    expect(fetchMock).not.toHaveBeenCalled()
    expect(payload.retrievalOutcome.status).toBe('cancelled')
    expect(payload.error).toBeUndefined()
  })

  test('初始轮零命中且已配置 Exa 时升级到 Exa 兜底', async () => {
    const fetchMock = jest.fn(async (input: any) => {
      const url = String(input)
      if (url.includes('exa')) {
        return jsonResponse({
          results: [{ title: 'Exa hit', url: 'https://example.com/exa-hit', text: 'exa body'.repeat(40) }],
        })
      }
      return new Response('boom', { status: 500 })
    })
    global.fetch = fetchMock as any

    const { payload } = await runSearch(
      new WebSearchToolHandler(
        createConfig({
          engines: ['tavily', 'metaso', 'exa'],
          apiKeys: { tavily: 'tv-key', metaso: 'mt-key', exa: 'ex-key' },
          parallelMaxEngines: 3,
          minSources: 1,
        }) as any,
      ),
      { query: 'q' },
      createContext(),
    )

    expect(payload.escalation).toMatchObject({ triggered: true, engine: 'exa' })
    expect(payload.retrievalOutcome.escalation).toMatchObject({ triggered: true, engine: 'exa', reason: 'exa_fallback' })
    expect(payload.hits).toHaveLength(1)
    expect(payload.retrievalOutcome.status).toBe('partial')
    expect(payload.retrievalOutcome.reason).toBe('partial_results')
  })

  test('并行 web_search 在半开探测在途时等待同键探测完成，避免 sibling 误判全部冷却', async () => {
    let now = 1_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)

    // 先触发两次失败，使 tavily 进入退避冷却（baseMs=5000）
    global.fetch = jest.fn(async () => new Response('boom', { status: 500 })) as any
    const config = createConfig({ engines: ['tavily'], apiKeys: { tavily: 'tv-key' } })
    for (const callId of ['call_seed_1', 'call_seed_2']) {
      await runSearch(new WebSearchToolHandler(config as any), { query: 'q' }, createContext(), callId)
    }

    // 推进时间使其进入半开可探测窗口
    now += 6_000

    // 第一个请求慢速成功，第二个请求 10ms 后并发进入
    let resolveFirst!: (res: Response) => void
    let fetchCalls = 0
    global.fetch = jest.fn(async () => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        return await new Promise<Response>((resolve) => {
          resolveFirst = resolve
        })
      }
      return tavilyBody([{ title: 'Second hit', url: 'https://example.com/second', content: 'ok' }])
    }) as any

    const firstPromise = runSearch(new WebSearchToolHandler(config as any), { query: 'first' }, createContext(), 'call_par_1')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const secondPromise = runSearch(new WebSearchToolHandler(config as any), { query: 'second' }, createContext(), 'call_par_2')

    // 在第一个探测返回前，第二个请求应等待而不是直接失败
    await new Promise((resolve) => setTimeout(resolve, 20))
    resolveFirst(tavilyBody([{ title: 'First hit', url: 'https://example.com/first', content: 'ok' }]))

    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first.payload.retrievalOutcome.status).toBe('success')
    expect(second.payload.retrievalOutcome.status).toBe('success')
    expect(first.payload.hits).toHaveLength(1)
    expect(second.payload.hits).toHaveLength(1)
    // 第一个探测成功后，第二个请求作为正常调用再次发起
    expect(fetchCalls).toBe(2)
  })

  test('并行 web_search 等待在途探测失败后报告真实冷却时间且不重复探测上游', async () => {
    let now = 2_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)

    global.fetch = jest.fn(async () => new Response('boom', { status: 500 })) as any
    const config = createConfig({ engines: ['tavily'], apiKeys: { tavily: 'tv-key' } })
    for (const callId of ['call_fail_1', 'call_fail_2']) {
      await runSearch(new WebSearchToolHandler(config as any), { query: 'q' }, createContext(), callId)
    }
    now += 6_000

    let resolveProbe!: (res: Response) => void
    let probeFetchCalls = 0
    global.fetch = jest.fn(async () => {
      probeFetchCalls += 1
      return await new Promise<Response>((resolve) => {
        resolveProbe = resolve
      })
    }) as any

    const firstPromise = runSearch(new WebSearchToolHandler(config as any), { query: 'first' }, createContext(), 'call_fail_par_1')
    await new Promise((resolve) => setTimeout(resolve, 10))
    const secondPromise = runSearch(new WebSearchToolHandler(config as any), { query: 'second' }, createContext(), 'call_fail_par_2')

    await new Promise((resolve) => setTimeout(resolve, 20))
    resolveProbe(new Response('boom', { status: 500 }))

    const [first, second] = await Promise.all([firstPromise, secondPromise])
    expect(first.payload.retrievalOutcome.status).toBe('failed')
    expect(second.payload.retrievalOutcome.status).toBe('failed')
    expect(probeFetchCalls).toBe(1)
    // 第二个请求在探测失败后重检应看到真实退避时间，而不是 0
    expect(second.payload.retrievalOutcome.reason).toBe('all_sources_cooling_down')
    expect(second.payload.retrievalOutcome.retryAfterMs).toBeGreaterThan(0)
  })

  test('parallelMaxEngines 小于配置引擎总数时，后续备用引擎（如 deepseek）不被提前截断', async () => {
    const fetchMock = jest.fn(async (input: any) => {
      const url = String(input)
      if (url.includes('deepseek')) {
        return jsonResponse({
          results: [
            {
              title: 'DeepSeek hit',
              url: 'https://example.com/deepseek',
              summary: 'deepseek search result',
            },
          ],
        })
      }
      return new Response('boom', { status: url.includes('exa') ? 402 : 432 })
    })
    global.fetch = fetchMock as any

    const { payload } = await runSearch(
      new WebSearchToolHandler(
        createConfig({
          engines: ['tavily', 'exa', 'deepseek'],
          apiKeys: { tavily: 'tv-key', exa: 'ex-key', deepseek: 'ds-key' },
          parallelMaxEngines: 2,
        }) as any,
      ),
      { query: 'deepseek v4.1 flash 1214' },
      createContext(),
    )

    expect(payload.escalation).toMatchObject({ triggered: true, engine: 'deepseek' })
    expect(payload.retrievalOutcome.status).toBe('partial')
    expect(payload.hits).toHaveLength(1)
    expect(payload.hits[0].url).toBe('https://example.com/deepseek')
    expect(payload.retrievalOutcome.engines).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ engine: 'deepseek', state: 'ok' }),
      ]),
    )
  })

  test('双查询初始轮仍遵守 parallelMaxEngines 的不同引擎上限，备用引擎留在回退', async () => {
    const fetchedEngines = new Set<string>()
    global.fetch = jest.fn(async (input: any) => {
      const url = String(input)
      const engine = url.includes('tavily') ? 'tavily' : url.includes('exa') ? 'exa' : 'deepseek'
      fetchedEngines.add(engine)
      if (engine === 'tavily') {
        return tavilyBody([{ title: 'T', url: 'https://example.com/t', content: 't' }])
      }
      if (engine === 'exa') {
        return jsonResponse({ results: [{ title: 'E', url: 'https://example.com/e', text: 'e' }] })
      }
      return jsonResponse({ results: [{ title: 'D', url: 'https://example.com/d', summary: 'd' }] })
    }) as any

    const { payload } = await runSearch(
      new WebSearchToolHandler(
        createConfig({
          engines: ['tavily', 'exa', 'deepseek'],
          apiKeys: { tavily: 'tv-key', exa: 'ex-key', deepseek: 'ds-key' },
          parallelMaxEngines: 2,
          autoBilingualMode: 'conditional',
          conflictEscalation: 'off',
        }) as any,
      ),
      { query: 'OpenAI release notes' },
      createContext(),
      'call_bilingual_cap',
    )

    const initialEngines = payload.routing.queryPlans.flatMap((plan: any) => plan.engines)
    expect(new Set(initialEngines).size).toBeLessThanOrEqual(2)
    expect(fetchedEngines.has('deepseek')).toBe(false)
    expect(payload.retrievalOutcome.status).toBe('success')
  })

  test('fallback 成功仍遵守 resultLimit 截断', async () => {
    global.fetch = jest.fn(async (input: any) => {
      const url = String(input)
      if (url.includes('deepseek')) {
        return jsonResponse({
          results: [
            { title: 'DeepSeek 1', url: 'https://example.com/d1', summary: 'one' },
            { title: 'DeepSeek 2', url: 'https://example.com/d2', summary: 'two' },
          ],
        })
      }
      return new Response('boom', { status: 500 })
    }) as any

    const { payload } = await runSearch(
      new WebSearchToolHandler(
        createConfig({
          engines: ['tavily', 'exa', 'deepseek'],
          apiKeys: { tavily: 'tv-key', exa: 'ex-key', deepseek: 'ds-key' },
          parallelMaxEngines: 2,
          resultLimit: 1,
        }) as any,
      ),
      { query: 'deepseek v4.1 flash 1214' },
      createContext(),
      'call_fallback_limit',
    )

    expect(payload.escalation).toMatchObject({ triggered: true, engine: 'deepseek' })
    expect(payload.hits).toHaveLength(1)
    expect(payload.hits[0].url).toBe('https://example.com/d1')
  })

  test('旧代际探测完成不能清掉新一代半开探测锁和冷却状态', async () => {
    let now = 3_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    const config = createConfig({ engines: ['tavily'], apiKeys: { tavily: 'tv-key' } })

    global.fetch = jest.fn(async () => new Response('boom', { status: 500 })) as any
    for (const callId of ['gen_seed_1', 'gen_seed_2']) {
      await runSearch(new WebSearchToolHandler(config as any), { query: 'q' }, createContext(), callId)
    }
    now += 6_000

    let oldProbeStarted!: () => void
    const oldProbeStartedPromise = new Promise<void>((resolve) => {
      oldProbeStarted = resolve
    })
    let resolveOldProbe!: (response: Response) => void
    global.fetch = jest.fn(async () => {
      oldProbeStarted()
      return await new Promise<Response>((resolve) => {
        resolveOldProbe = resolve
      })
    }) as any
    const oldProbePromise = runSearch(
      new WebSearchToolHandler(config as any),
      { query: 'old' },
      createContext(),
      'old_gen_probe',
    )
    await oldProbeStartedPromise

    // 进程级重置后旧请求仍在途；随后新一代重新积累冷却并占用半开探测锁
    getEngineBackoff().reset()
    global.fetch = jest.fn(async () => new Response('boom', { status: 500 })) as any
    for (const callId of ['gen2_seed_1', 'gen2_seed_2']) {
      await runSearch(new WebSearchToolHandler(config as any), { query: 'q' }, createContext(), callId)
    }
    now += 6_000

    let newProbeStarted!: () => void
    const newProbeStartedPromise = new Promise<void>((resolve) => {
      newProbeStarted = resolve
    })
    let resolveNewProbe!: (response: Response) => void
    global.fetch = jest.fn(async () => {
      newProbeStarted()
      return await new Promise<Response>((resolve) => {
        resolveNewProbe = resolve
      })
    }) as any
    const newProbePromise = runSearch(
      new WebSearchToolHandler(config as any),
      { query: 'new' },
      createContext(),
      'new_gen_probe',
    )
    await newProbeStartedPromise

    resolveOldProbe(tavilyBody([{ title: 'Old hit', url: 'https://example.com/old', content: 'ok' }]))
    const oldResult = await oldProbePromise
    expect(oldResult.payload.retrievalOutcome.status).toBe('success')

    const followupFetch = jest.fn(async () =>
      tavilyBody([{ title: 'Followup hit', url: 'https://example.com/followup', content: 'ok' }]))
    global.fetch = followupFetch as any
    const followupPromise = runSearch(
      new WebSearchToolHandler(config as any),
      { query: 'followup' },
      createContext(),
      'new_gen_followup',
    )
    await new Promise((resolve) => setImmediate(resolve))
    expect(followupFetch).not.toHaveBeenCalled()

    resolveNewProbe(tavilyBody([{ title: 'New hit', url: 'https://example.com/new', content: 'ok' }]))
    const [newResult, followupResult] = await Promise.all([newProbePromise, followupPromise])
    expect(newResult.payload.retrievalOutcome.status).toBe('success')
    expect(followupResult.payload.retrievalOutcome.status).toBe('success')
    expect(followupFetch).toHaveBeenCalledTimes(1)
  })

  test('同代际先发出的普通请求成功不能结束在途半开探测或提前唤醒等待者', async () => {
    let now = 4_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    const config = createConfig({ engines: ['tavily'], apiKeys: { tavily: 'tv-key' } })

    let resolveNormal!: (response: Response) => void
    let markNormalStarted!: () => void
    const normalStarted = new Promise<void>((resolve) => {
      markNormalStarted = resolve
    })
    let resolveProbe!: (response: Response) => void
    let markProbeStarted!: () => void
    const probeStarted = new Promise<void>((resolve) => {
      markProbeStarted = resolve
    })
    let fetchCalls = 0
    global.fetch = jest.fn(async () => {
      fetchCalls += 1
      if (fetchCalls === 1) {
        markNormalStarted()
        return await new Promise<Response>((resolve) => {
          resolveNormal = resolve
        })
      }
      if (fetchCalls <= 3) return new Response('boom', { status: 500 })
      if (fetchCalls === 4) {
        markProbeStarted()
        return await new Promise<Response>((resolve) => {
          resolveProbe = resolve
        })
      }
      return tavilyBody([{ title: 'Sibling hit', url: 'https://example.com/sibling', content: 'ok' }])
    }) as any

    const normalPromise = runSearch(
      new WebSearchToolHandler(config as any),
      { query: 'normal' },
      createContext(),
      'call_normal_before_probe',
    )
    await normalStarted

    for (const callId of ['call_probe_seed_1', 'call_probe_seed_2']) {
      await runSearch(new WebSearchToolHandler(config as any), { query: 'q' }, createContext(), callId)
    }
    now += 6_000

    const probePromise = runSearch(
      new WebSearchToolHandler(config as any),
      { query: 'probe' },
      createContext(),
      'call_probe_owner',
    )
    await probeStarted

    let siblingSettled = false
    const siblingPromise = runSearch(
      new WebSearchToolHandler(config as any),
      { query: 'sibling' },
      createContext(),
      'call_sibling_waiter',
    ).then((result) => {
      siblingSettled = true
      return result
    })
    await new Promise((resolve) => setImmediate(resolve))
    expect(siblingSettled).toBe(false)

    resolveNormal(tavilyBody([{ title: 'Old normal hit', url: 'https://example.com/normal', content: 'ok' }]))
    const normalResult = await normalPromise
    expect(normalResult.payload.retrievalOutcome.status).toBe('success')
    await new Promise((resolve) => setImmediate(resolve))
    expect(siblingSettled).toBe(false)
    expect(fetchCalls).toBe(4)

    const key = buildEngineBackoffKey({ engine: 'tavily', apiKey: 'tv-key', connectionId: 100 })
    expect(getEngineBackoff().isProbeInFlight(key)).toBe(true)

    resolveProbe(new Response('boom', { status: 500 }))
    const [probeResult, siblingResult] = await Promise.all([probePromise, siblingPromise])
    expect(probeResult.payload.retrievalOutcome.status).toBe('failed')
    expect(siblingResult.payload.retrievalOutcome.reason).toBe('all_sources_cooling_down')
    expect(siblingResult.payload.retrievalOutcome.retryAfterMs).toBeGreaterThan(0)
    expect(fetchCalls).toBe(4)
  })

  test('同一引擎多任务在探针中混合成败时按整组结算，不留下顺序相关的失败计数', async () => {
    let now = 5_000_000
    jest.spyOn(Date, 'now').mockImplementation(() => now)
    const seedConfig = createConfig({ engines: ['tavily'], apiKeys: { tavily: 'tv-key' } })
    global.fetch = jest.fn(async () => new Response('boom', { status: 500 })) as any
    for (const callId of ['multi_seed_1', 'multi_seed_2']) {
      await runSearch(new WebSearchToolHandler(seedConfig as any), { query: 'q' }, createContext(), callId)
    }
    now += 6_000

    const probeConfig = createConfig({
      engines: ['tavily'],
      apiKeys: { tavily: 'tv-key' },
      autoBilingualMode: 'conditional',
      parallelMaxQueriesPerCall: 2,
      parallelMaxEngines: 1,
    })
    let probeFetchCalls = 0
    global.fetch = jest.fn(async () => {
      probeFetchCalls += 1
      if (probeFetchCalls === 1) {
        return tavilyBody([{ title: 'First', url: 'https://example.com/first', content: 'ok' }])
      }
      return new Response('boom', { status: 500 })
    }) as any

    const probeResult = await runSearch(
      new WebSearchToolHandler(probeConfig as any),
      { query: 'OpenAI release notes' },
      createContext(),
      'call_probe_mixed',
    )
    expect(probeResult.payload.expandedQueries).toHaveLength(2)
    expect(probeFetchCalls).toBe(2)
    expect(probeResult.payload.retrievalOutcome.status).toBe('partial')

    global.fetch = jest.fn(async () => new Response('boom', { status: 500 })) as any
    await runSearch(
      new WebSearchToolHandler(seedConfig as any),
      { query: 'after mixed probe' },
      createContext(),
      'call_after_mixed_probe',
    )
    const key = buildEngineBackoffKey({ engine: 'tavily', apiKey: 'tv-key', connectionId: 100 })
    expect(getEngineBackoff().inspect(key).blocked).toBe(false)
    expect(getEngineBackoff().size()).toBe(1)
  })
})

describe('EngineBackoffRegistry', () => {
  test('阈值、指数退避、半开单飞与恢复', () => {
    let now = 0
    const registry = new EngineBackoffRegistry({ now: () => now, threshold: 2, baseMs: 1000, factor: 2, maxMs: 8000 })
    const key = 'engine|credential'

    expect(registry.inspect(key)).toMatchObject({ blocked: false, probe: false, retryAfterMs: 0 })
    registry.recordFailure(key, 'upstream_error')
    expect(registry.inspect(key).blocked).toBe(false)

    registry.recordFailure(key, 'upstream_error')
    expect(registry.inspect(key)).toMatchObject({ blocked: true, retryAfterMs: 1000 })

    now = 1000
    expect(registry.inspect(key)).toMatchObject({ blocked: false, probe: true })
    expect(registry.acquireProbe(key)).toBe(true)
    expect(registry.acquireProbe(key)).toBe(false)

    registry.recordFailure(key, 'upstream_error')
    expect(registry.inspect(key)).toMatchObject({ blocked: true, retryAfterMs: 2000 })

    now = 3000
    expect(registry.inspect(key)).toMatchObject({ blocked: false, probe: true })
    expect(registry.acquireProbe(key)).toBe(true)
    registry.recordSuccess(key)
    expect(registry.inspect(key)).toMatchObject({ blocked: false, probe: false, retryAfterMs: 0 })
  })

  test('429 按 Retry-After 直接开启并封顶', () => {
    let now = 0
    const registry = new EngineBackoffRegistry({ now: () => now, threshold: 2, baseMs: 1000, factor: 2, maxMs: 5000 })
    registry.recordFailure('k', 'rate_limited', { retryAfterMs: 12_000 })
    expect(registry.inspect('k')).toMatchObject({ blocked: true, retryAfterMs: 5000 })
  })

  test('取消、缺凭据与不支持不计入退避', () => {
    const registry = new EngineBackoffRegistry({ threshold: 1 })
    for (const kind of ['cancelled', 'no_credential', 'unsupported', 'invalid_response'] as const) {
      registry.recordFailure('k', kind)
      expect(registry.inspect('k').blocked).toBe(false)
    }
  })

  test('有界：条目数上限内按最久未用淘汰', () => {
    let now = 0
    const registry = new EngineBackoffRegistry({ now: () => now, threshold: 1, baseMs: 1000, maxEntries: 2 })
    registry.recordFailure('a', 'upstream_error')
    now += 1
    registry.recordFailure('b', 'upstream_error')
    now += 1
    registry.recordFailure('c', 'upstream_error')
    expect(registry.inspect('a').blocked).toBe(false)
    expect(registry.inspect('b').blocked).toBe(true)
    expect(registry.inspect('c').blocked).toBe(true)
    expect(registry.size()).toBe(2)
  })

  test('淘汰不会丢弃在途探测，等待者会收到探测结束', async () => {
    let now = 0
    const registry = new EngineBackoffRegistry({
      now: () => now,
      threshold: 1,
      baseMs: 1000,
      maxMs: 8000,
      maxEntries: 2,
      minProbeIntervalMs: 0,
    })
    registry.recordFailure('probe-key', 'upstream_error')
    now = 1000
    expect(registry.inspect('probe-key')).toMatchObject({ blocked: false, probe: true })
    expect(registry.acquireProbe('probe-key')).toBe(true)

    let resolved = false
    const waiting = registry.waitForProbe('probe-key').then(() => {
      resolved = true
    })
    registry.recordFailure('b', 'upstream_error')
    registry.recordFailure('c', 'upstream_error')

    expect(registry.isProbeInFlight('probe-key')).toBe(true)
    registry.recordFailure('probe-key', 'upstream_error')
    await waiting
    await new Promise((resolve) => setImmediate(resolve))
    expect(resolved).toBe(true)
    expect(registry.inspect('probe-key').blocked).toBe(true)
    expect(registry.acquireProbe('probe-key')).toBe(false)
  })

  test('带代际的普通成功（无 lease）不能替他人的半开探测收尾', async () => {
    let now = 0
    const registry = new EngineBackoffRegistry({
      now: () => now,
      threshold: 1,
      baseMs: 1000,
      maxMs: 8000,
      minProbeIntervalMs: 0,
    })
    registry.recordFailure('k', 'upstream_error')
    now = 1000
    const epoch = registry.currentEpoch()
    const lease = registry.acquireProbeLease('k')
    expect(lease).not.toBeNull()

    let woke = false
    const waiting = registry.waitForProbe('k').then(() => {
      woke = true
    })
    registry.recordSuccess('k', { epoch })
    await new Promise((resolve) => setImmediate(resolve))
    expect(woke).toBe(false)
    expect(registry.isProbeInFlight('k')).toBe(true)
    expect(registry.acquireProbe('k')).toBe(false)

    registry.recordSuccess('k', { epoch, lease: lease! })
    await waiting
    expect(woke).toBe(true)
    expect(registry.isProbeInFlight('k')).toBe(false)
    expect(registry.inspect('k')).toMatchObject({ blocked: false, probe: false })
  })
})

describe('失败投影的单一事实源', () => {
  test('可重试种类只有一处定义，取消/缺凭据/不支持/无效响应都不计入', () => {
    expect(Array.from(RETRYABLE_WEB_SEARCH_FAILURE_KINDS).sort()).toEqual([
      'network',
      'rate_limited',
      'timeout',
      'upstream_error',
    ])
  })

  test('读取失败的两套投影来自同一张表，实质分歧保留', () => {
    // 实质分歧：同一错误码在 failureKind 与 reason 上取值不同，合并时不能压平
    expect(mapReadFailureProjection('HTTP_403')).toEqual({
      failureKind: 'upstream_error',
      reason: 'blocked',
    })
    expect(mapReadFailureProjection('EMPTY_CONTENT')).toEqual({
      failureKind: 'invalid_response',
      reason: 'empty',
    })
    expect(mapReadFailureProjection('BODY_TOO_LARGE')).toEqual({
      failureKind: 'upstream_error',
      reason: 'too_large',
    })
    expect(mapReadFailureProjection('TIMEOUT')).toEqual({ failureKind: 'timeout', reason: 'timeout' })
    expect(mapReadFailureProjection('FETCH_FAILED')).toEqual({ failureKind: 'network', reason: 'network' })
    expect(mapReadFailureKind('CANCELLED')).toBe('cancelled')
    expect(mapReadFailureProjection(undefined)).toEqual({
      failureKind: 'upstream_error',
      reason: 'unknown',
    })
  })
})

describe('半开探测锁的释放', () => {
  test('已取得半开锁后遇到不可重试失败：不推进冷却但释放锁，随后仍能探测', () => {
    let now = 0
    const registry = new EngineBackoffRegistry({
      now: () => now,
      threshold: 2,
      baseMs: 1000,
      factor: 2,
      maxMs: 8000,
      minProbeIntervalMs: 0,
    })
    const key = 'engine|credential'
    registry.recordFailure(key, 'upstream_error')
    now += 1
    registry.recordFailure(key, 'upstream_error')
    const coolingBefore = registry.inspect(key)
    expect(coolingBefore.blocked).toBe(true)

    // 冷却期内的一次受控探测先把锁拿在手上
    expect(registry.acquireProbe(key, { allowCooling: true })).toBe(true)
    // 探测结果是不可重试失败：冷却不推进，但锁必须释放
    registry.recordFailure(key, 'unsupported')
    expect(registry.inspect(key)).toEqual(coolingBefore)
    expect(registry.acquireProbe(key, { allowCooling: true })).toBe(true)
  })

  test('取消同样不推进冷却，并释放已取得的探测锁', () => {
    let now = 0
    const registry = new EngineBackoffRegistry({
      now: () => now,
      threshold: 2,
      baseMs: 1000,
      factor: 2,
      maxMs: 8000,
      minProbeIntervalMs: 0,
    })
    const key = 'engine|credential'
    registry.recordFailure(key, 'rate_limited')
    now += 1
    registry.recordFailure(key, 'rate_limited')
    expect(registry.acquireProbe(key, { allowCooling: true })).toBe(true)

    registry.recordFailure(key, 'cancelled')
    expect(registry.inspect(key)).toMatchObject({ blocked: true })
    expect(registry.acquireProbe(key, { allowCooling: true })).toBe(true)
  })
})
