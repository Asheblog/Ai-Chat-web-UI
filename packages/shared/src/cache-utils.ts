/**
 * 通用内存缓存与并发去重工具 —— backend / frontend / mobile 三端共用。
 *
 * 必须保持 React Native / Browser / Node 三端安全：
 * 严禁依赖 DOM / Node / Buffer API 或后台定时器，过期采用惰性校验 + 满容淘汰清理。
 */

export interface TtlCacheOptions {
  ttlMs: number
  maxEntries: number
  now?: () => number
}

export interface TtlCache<K, V> {
  get(key: K): V | undefined
  set(key: K, value: V, ttlMsOverride?: number): void
  delete(key: K): boolean
  clear(): void
  invalidateWhere(predicate: (key: K, value: V) => boolean): number
  size(): number
}

interface TtlCacheEntry<V> {
  value: V
  expiresAt: number
}

const normalizeMaxEntries = (raw: number): number => {
  if (typeof raw !== 'number' || Number.isNaN(raw)) return 0
  if (raw === Number.POSITIVE_INFINITY) return Number.POSITIVE_INFINITY
  return Math.floor(raw)
}

const isValidPositiveTtl = (ttlMs: number): boolean =>
  typeof ttlMs === 'number' && !Number.isNaN(ttlMs) && ttlMs > 0

/**
 * 创建带 TTL 惰性过期与真 LRU 淘汰的内存缓存。
 *
 * - maxEntries <= 0 时返回只读安全空缓存（写入为空操作）
 * - effectiveTtl <= 0 时不缓存（若 key 已有旧值则一并移除，避免读取过期残留）
 */
export function createTtlCache<K, V>(options: TtlCacheOptions): TtlCache<K, V> {
  const maxEntries = normalizeMaxEntries(options.maxEntries)
  if (maxEntries <= 0) {
    return {
      get: () => undefined,
      set: () => {},
      delete: () => false,
      clear: () => {},
      invalidateWhere: () => 0,
      size: () => 0,
    }
  }

  const defaultTtlMs = options.ttlMs
  const now = typeof options.now === 'function' ? options.now : () => Date.now()
  const entries = new Map<K, TtlCacheEntry<V>>()
  // 维护最早过期时间下界：未到该时刻时跳过全表扫描，保持热路径 O(1)
  let minExpiresAt = Number.POSITIVE_INFINITY

  const recomputeMinExpiresAt = (): void => {
    let nextMin = Number.POSITIVE_INFINITY
    for (const entry of entries.values()) {
      if (entry.expiresAt < nextMin) {
        nextMin = entry.expiresAt
      }
    }
    minExpiresAt = nextMin
  }

  const pruneExpired = (currentTime: number): void => {
    let nextMin = Number.POSITIVE_INFINITY
    for (const [key, entry] of entries) {
      if (currentTime >= entry.expiresAt) {
        entries.delete(key)
      } else if (entry.expiresAt < nextMin) {
        nextMin = entry.expiresAt
      }
    }
    minExpiresAt = nextMin
  }

  return {
    get(key: K): V | undefined {
      const entry = entries.get(key)
      if (!entry) return undefined

      if (now() >= entry.expiresAt) {
        entries.delete(key)
        if (entries.size === 0) {
          minExpiresAt = Number.POSITIVE_INFINITY
        }
        return undefined
      }

      // 命中后删除重插以刷新 Map 尾部顺序（最近最少使用置后）
      entries.delete(key)
      entries.set(key, entry)
      return entry.value
    },

    set(key: K, value: V, ttlMsOverride?: number): void {
      const effectiveTtl = ttlMsOverride !== undefined ? ttlMsOverride : defaultTtlMs
      if (!isValidPositiveTtl(effectiveTtl)) {
        entries.delete(key)
        if (entries.size === 0) {
          minExpiresAt = Number.POSITIVE_INFINITY
        }
        return
      }

      const currentTime = now()
      const expiresAt = currentTime + effectiveTtl

      if (entries.has(key)) {
        entries.delete(key)
      } else if (entries.size >= maxEntries) {
        if (currentTime >= minExpiresAt) {
          pruneExpired(currentTime)
        }
        while (entries.size >= maxEntries) {
          const oldest = entries.keys().next()
          if (oldest.done) break
          entries.delete(oldest.value)
        }
        if (entries.size === 0) {
          minExpiresAt = Number.POSITIVE_INFINITY
        }
      }

      entries.set(key, { value, expiresAt })
      if (expiresAt < minExpiresAt) {
        minExpiresAt = expiresAt
      }
    },

    delete(key: K): boolean {
      const entry = entries.get(key)
      if (!entry) return false
      entries.delete(key)
      if (entries.size === 0) {
        minExpiresAt = Number.POSITIVE_INFINITY
      }
      return now() < entry.expiresAt
    },

    clear(): void {
      entries.clear()
      minExpiresAt = Number.POSITIVE_INFINITY
    },

    invalidateWhere(predicate: (key: K, value: V) => boolean): number {
      const currentTime = now()
      let removed = 0
      for (const [key, entry] of Array.from(entries.entries())) {
        if (entries.get(key) !== entry) continue
        if (currentTime >= entry.expiresAt) {
          entries.delete(key)
          continue
        }
        if (predicate(key, entry.value) && entries.get(key) === entry) {
          entries.delete(key)
          removed += 1
        }
      }

      if (entries.size === 0) {
        minExpiresAt = Number.POSITIVE_INFINITY
      } else if (currentTime >= minExpiresAt) {
        recomputeMinExpiresAt()
      }
      return removed
    },

    size(): number {
      const currentTime = now()
      if (currentTime >= minExpiresAt) {
        pruneExpired(currentTime)
      }
      return entries.size
    },
  }
}

export interface InFlightDeduper<K, V> {
  run(key: K, factory: () => Promise<V>): Promise<V>
  has(key: K): boolean
  clear(): void
}

/**
 * 创建按 key 合并并发异步请求的去重器。
 *
 * - 同 key 并发调用复用同一在途 Promise
 * - settled（resolve 或 reject）后自动移除，且仅移除仍指向当前 Promise 的 key
 */
export function createInFlightDeduper<K, V>(): InFlightDeduper<K, V> {
  const inFlight = new Map<K, Promise<V>>()

  return {
    run(key: K, factory: () => Promise<V>): Promise<V> {
      const existing = inFlight.get(key)
      if (existing) {
        return existing
      }

      let sourcePromise: Promise<V>
      try {
        sourcePromise = Promise.resolve(factory())
      } catch (error) {
        return Promise.reject(error)
      }

      const tracked: Promise<V> = sourcePromise.finally(() => {
        if (inFlight.get(key) === tracked) {
          inFlight.delete(key)
        }
      })

      inFlight.set(key, tracked)
      return tracked
    },

    has(key: K): boolean {
      return inFlight.has(key)
    },

    clear(): void {
      inFlight.clear()
    },
  }
}
