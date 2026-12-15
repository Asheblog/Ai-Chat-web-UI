/**
 * 搜索引擎退避：进程内有界，按「连接 + 凭据身份 + 引擎 + endpoint 源」隔离。
 *
 * 目的与边界（#119）：
 * - 持续上游失败时停止打击同一个凭据，但不同连接/不同轮换凭据互不影响；
 * - 指数退避有上限，冷却后只放行一次半开探测（单飞，不允许并发绕过）；
 * - 取消、缺凭据、不支持与固定形态的无效响应不计入退避；
 * - 键里的凭据指纹只用于隔离，不写日志、不进模型载荷。
 */

import { createHash } from 'node:crypto'
import {
  RETRYABLE_WEB_SEARCH_FAILURE_KINDS,
  type WebSearchTaskFailureKind,
} from '../../../utils/web-search'

export interface BackoffInspection {
  blocked: boolean
  /** 冷却结束，允许一次半开探测（需要先 acquireProbe 成功）。 */
  probe: boolean
  retryAfterMs: number
}

export interface EngineBackoffOptions {
  now?: () => number
  /** 连续多少次可重试失败后开启退避。 */
  threshold?: number
  baseMs?: number
  factor?: number
  maxMs?: number
  maxEntries?: number
  /** 冷却期内「提前探测」的最小间隔：保证探测自身也有界。 */
  minProbeIntervalMs?: number
}

const DEFAULT_OPTIONS: Required<EngineBackoffOptions> = {
  now: () => Date.now(),
  threshold: 2,
  baseMs: 5_000,
  factor: 2,
  maxMs: 60_000,
  maxEntries: 64,
  minProbeIntervalMs: 2_000,
}

export interface ProbeLease {
  readonly key: string
  readonly epoch: number
  readonly probeId: number
}

interface ActiveProbe {
  id: number
  promise: Promise<void>
  resolve: () => void
}

interface BackoffEntry {
  failures: number
  retryAt: number
  activeProbe: ActiveProbe | null
  lastProbeAt: number | null
  lastUsedAt: number
}

const finishProbe = (entry: BackoffEntry, probeId?: number): void => {
  const active = entry.activeProbe
  if (!active) return
  if (probeId !== undefined && active.id !== probeId) return
  entry.activeProbe = null
  active.resolve()
}

export class EngineBackoffRegistry {
  private readonly options: Required<EngineBackoffOptions>
  private readonly entries = new Map<string, BackoffEntry>()
  private epoch = 0
  private nextProbeId = 0

  constructor(options: EngineBackoffOptions = {}) {
    this.options = { ...DEFAULT_OPTIONS, ...options }
  }

  inspect(key: string): BackoffInspection {
    const entry = this.entries.get(key)
    if (!entry || entry.failures < this.options.threshold) {
      return { blocked: false, probe: false, retryAfterMs: 0 }
    }
    const now = this.options.now()
    entry.lastUsedAt = now
    if (now >= entry.retryAt) return { blocked: false, probe: true, retryAfterMs: 0 }
    return { blocked: true, probe: false, retryAfterMs: entry.retryAt - now }
  }

  /**
   * 半开探测必须单飞：并发的同类请求不能各自绕过一次冷却。
   * allowCooling 用于「所有引擎都在冷却」时的一次受控提前探测，
   * 它同样受单飞与最小间隔约束，不会让每次请求都绕过退避。
   */
  currentEpoch(): number {
    return this.epoch
  }

  acquireProbeLease(key: string, options: { allowCooling?: boolean } = {}): ProbeLease | null {
    const entry = this.entries.get(key)
    if (!entry || entry.failures < this.options.threshold) return null
    if (entry.activeProbe) return null
    const now = this.options.now()
    if (now < entry.retryAt) {
      if (!options.allowCooling) return null
      if (entry.lastProbeAt !== null && now - entry.lastProbeAt < this.options.minProbeIntervalMs) return null
    }
    const probe = this.startProbe(entry)
    entry.lastProbeAt = now
    return { key, epoch: this.epoch, probeId: probe.id }
  }

  acquireProbe(key: string, options: { allowCooling?: boolean } = {}): boolean {
    const entry = this.entries.get(key)
    if (!entry || entry.failures < this.options.threshold) return true
    return this.acquireProbeLease(key, options) !== null
  }

  isProbeInFlight(key: string): boolean {
    return Boolean(this.entries.get(key)?.activeProbe)
  }

  async waitForProbe(key: string, signal?: AbortSignal): Promise<void> {
    const entry = this.entries.get(key)
    const promise = entry?.activeProbe?.promise
    if (!promise || signal?.aborted) return
    await new Promise<void>((resolve) => {
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        if (signal) signal.removeEventListener('abort', onAbort)
        resolve()
      }
      const onAbort = () => finish()
      if (signal) signal.addEventListener('abort', onAbort, { once: true })
      promise.then(finish, finish)
    })
  }

  releaseProbe(key: string, options: { lease?: ProbeLease; epoch?: number } = {}): void {
    if (options.epoch !== undefined && options.epoch !== this.epoch) return
    if (options.lease && options.lease.epoch !== this.epoch) return
    const entry = this.entries.get(key)
    if (!entry) return
    finishProbe(entry, options.lease?.probeId)
  }

  recordSuccess(key: string, options: { lease?: ProbeLease; epoch?: number } = {}): void {
    if (options.epoch !== undefined && options.epoch !== this.epoch) return
    if (options.lease && options.lease.epoch !== this.epoch) return
    const entry = this.entries.get(key)
    // 同代际的普通请求（无 lease）可能早于当前半开探测发出；它的结果不能替探测解锁或清空冷却。
    if (entry?.activeProbe && !options.lease && options.epoch !== undefined) return
    if (options.lease && entry?.activeProbe?.id !== options.lease.probeId) return
    if (entry) finishProbe(entry, options.lease?.probeId)
    this.entries.delete(key)
  }

  recordFailure(
    key: string,
    kind: WebSearchTaskFailureKind,
    options: { retryAfterMs?: number; lease?: ProbeLease; epoch?: number } = {},
  ): void {
    const { lease, epoch } = options
    if (epoch !== undefined && epoch !== this.epoch) return
    if (lease && lease.epoch !== this.epoch) return
    const existing = this.entries.get(key)
    if (existing?.activeProbe && !lease && epoch !== undefined) return
    if (!RETRYABLE_WEB_SEARCH_FAILURE_KINDS.has(kind)) {
      // 不可重试失败不推进冷却，但必须释放已占用的半开探测锁：
      // 调用方会同步清空自己持有的探测键，锁留在这里就再也没人释放，引擎会永久锁死。
      if (!existing) return
      if (lease) {
        finishProbe(existing, lease.probeId)
        return
      }
      if (epoch === undefined) finishProbe(existing)
      return
    }
    const now = this.options.now()
    if (lease && existing?.activeProbe?.id !== lease.probeId) return
    const entry = existing ?? {
      failures: 0,
      retryAt: 0,
      activeProbe: null,
      lastProbeAt: null,
      lastUsedAt: now,
    }
    entry.failures += 1
    entry.lastUsedAt = now
    // 上游显式给出 Retry-After 时直接进入冷却，不额外累计到阈值
    if (typeof options.retryAfterMs === 'number' && Number.isFinite(options.retryAfterMs)) {
      entry.failures = Math.max(entry.failures, this.options.threshold)
    }
    const exponent = Math.max(0, entry.failures - this.options.threshold)
    const exponential = this.options.baseMs * Math.pow(this.options.factor, exponent)
    const hinted = typeof options.retryAfterMs === 'number' ? Math.max(this.options.baseMs, options.retryAfterMs) : 0
    const delay = Math.min(this.options.maxMs, Math.max(exponential, hinted))
    entry.retryAt = now + delay
    this.entries.set(key, entry)
    if (lease) finishProbe(entry, lease.probeId)
    else if (epoch === undefined) finishProbe(entry)
    this.evictOverflow()
  }

  size(): number {
    return this.entries.size
  }

  reset(): void {
    this.epoch += 1
    for (const entry of this.entries.values()) {
      finishProbe(entry)
    }
    this.entries.clear()
  }

  private startProbe(entry: BackoffEntry): ActiveProbe {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
      resolve = done
    })
    const probe: ActiveProbe = { id: ++this.nextProbeId, promise, resolve }
    entry.activeProbe = probe
    return probe
  }

  private evictOverflow(): void {
    if (this.entries.size <= this.options.maxEntries) return
    let oldestKey: string | null = null
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, entry] of this.entries) {
      // 在途探测有等待者持有 promise；淘汰它会让等待者失去唤醒源且破坏单飞
      if (entry.activeProbe) continue
      if (entry.lastUsedAt < oldestAt) {
        oldestAt = entry.lastUsedAt
        oldestKey = key
      }
    }
    if (oldestKey) this.entries.delete(oldestKey)
  }
}

/**
 * 凭据指纹只用于把不同 key 的退避状态隔离开，不输出、不落日志。
 * 同一份 key 轮换前后是不同的身份，各自独立恢复。
 */
export const credentialFingerprint = (apiKey?: string): string => {
  const key = (apiKey || '').trim()
  if (!key) return 'no-credential'
  return createHash('sha256').update(key).digest('hex').slice(0, 12)
}

const endpointOrigin = (endpoint?: string): string => {
  if (!endpoint) return ''
  try {
    return new URL(endpoint).origin
  } catch {
    return endpoint
  }
}

export const buildEngineBackoffKey = (input: {
  engine: string
  apiKey?: string
  endpoint?: string
  connectionId?: number | null
}): string =>
  [
    input.connectionId ?? 'anonymous',
    input.engine.trim().toLowerCase(),
    credentialFingerprint(input.apiKey),
    endpointOrigin(input.endpoint),
  ].join('|')

let registry = new EngineBackoffRegistry()

export const getEngineBackoff = (): EngineBackoffRegistry => registry

/** 测试与进程级重置：清空所有引擎的退避状态。 */
export const resetWebSearchBackoff = (): void => {
  registry.reset()
}
