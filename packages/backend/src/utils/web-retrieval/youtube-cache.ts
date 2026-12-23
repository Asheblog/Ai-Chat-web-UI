/**
 * YouTube 专用通道的有界持久化磁盘缓存。
 *
 * - 缓存条目以 SHA-256 哈希命名，单文件 JSON 原子写入（.tmp + rename）；
 * - 过期即删除，损坏文件自愈清理；
 * - 总量与条目数有上限（默认 500 条 / 32 MiB），按 mtime 淘汰最旧条目；
 * - 测试环境默认关闭，除非显式传入 cacheDir。
 */

import { createHash, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'

export const YOUTUBE_VIDEO_CACHE_TTL_MS = 7 * 24 * 60 * 60_000
export const YOUTUBE_VIDEO_NO_TRANSCRIPT_TTL_MS = 6 * 60 * 60_000
export const YOUTUBE_LISTING_CACHE_TTL_MS = 30 * 60_000

const DEFAULT_MAX_ENTRIES = 500
const DEFAULT_MAX_BYTES = 32 * 1024 * 1024

interface CacheEnvelope<T> {
  expiresAt: number
  storedAt: number
  value: T
}

export interface YoutubeDiskCacheOptions {
  cacheDir?: string
  maxEntries?: number
  maxBytes?: number
  now?: () => number
}

export const resolveDefaultYoutubeCacheDir = (env: NodeJS.ProcessEnv = process.env): string | undefined => {
  if (env.NODE_ENV === 'test') return undefined
  const appDataRoot = (env.APP_DATA_DIR || env.DATA_DIR || '').trim() || path.resolve(process.cwd(), 'data')
  return path.join(appDataRoot, 'cache', 'youtube')
}

export class YoutubeDiskCache<T> {
  private readonly cacheDir?: string
  private readonly maxEntries: number
  private readonly maxBytes: number
  private readonly now: () => number

  constructor(options: YoutubeDiskCacheOptions = {}) {
    this.cacheDir = options.cacheDir
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES
    this.now = options.now ?? Date.now
  }

  get enabled(): boolean {
    return Boolean(this.cacheDir)
  }

  private filePath(key: string): string | undefined {
    if (!this.cacheDir) return undefined
    const hash = createHash('sha256').update(key).digest('hex')
    return path.join(this.cacheDir, `${hash}.json`)
  }

  async get(key: string): Promise<T | undefined> {
    const target = this.filePath(key)
    if (!target) return undefined
    try {
      const raw = await fsp.readFile(target, 'utf8')
      const parsed = JSON.parse(raw) as CacheEnvelope<T>
      if (!parsed || typeof parsed.expiresAt !== 'number' || parsed.expiresAt <= this.now()) {
        await fsp.unlink(target).catch(() => undefined)
        return undefined
      }
      return parsed.value
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: string }).code : undefined
      if (code !== 'ENOENT') {
        await fsp.unlink(target).catch(() => undefined)
      }
      return undefined
    }
  }

  async set(key: string, value: T, ttlMs: number): Promise<void> {
    const target = this.filePath(key)
    if (!target || ttlMs <= 0) return
    const now = this.now()
    const envelope: CacheEnvelope<T> = {
      expiresAt: now + ttlMs,
      storedAt: now,
      value,
    }
    const serialized = JSON.stringify(envelope)
    if (Buffer.byteLength(serialized, 'utf8') > this.maxBytes) return
    const tempPath = target + '.' + randomUUID() + '.tmp'
    try {
      await fsp.mkdir(path.dirname(target), { recursive: true })
      await fsp.writeFile(tempPath, serialized, 'utf8')
      await fsp.rename(tempPath, target)
      await this.evictOverflow()
    } catch {
      await fsp.unlink(tempPath).catch(() => undefined)
      // 磁盘缓存失败不应阻断读页主流程
    }
  }

  private async evictOverflow(): Promise<void> {
    if (!this.cacheDir) return
    try {
      const names = await fsp.readdir(this.cacheDir)
      const jsonNames = names.filter((name) => name.endsWith('.json'))
      if (jsonNames.length <= this.maxEntries) {
        // 即使条目数未超限，也检查总字节上限（低成本 stat 遍历）
        let totalBytes = 0
        for (const name of jsonNames) {
          try {
            const stat = await fsp.stat(path.join(this.cacheDir, name))
            totalBytes += stat.size
          } catch {
            // ignore vanished file
          }
        }
        if (totalBytes <= this.maxBytes) return
      }
      const entries: Array<{ name: string; size: number; mtimeMs: number }> = []
      let totalBytes = 0
      for (const name of jsonNames) {
        try {
          const stat = await fsp.stat(path.join(this.cacheDir, name))
          totalBytes += stat.size
          entries.push({ name, size: stat.size, mtimeMs: stat.mtimeMs })
        } catch {
          // ignore vanished file
        }
      }
      if (entries.length <= this.maxEntries && totalBytes <= this.maxBytes) return
      entries.sort((a, b) => a.mtimeMs - b.mtimeMs)
      let remaining = entries.length
      let bytes = totalBytes
      for (const entry of entries) {
        if (remaining <= this.maxEntries && bytes <= this.maxBytes) break
        await fsp.unlink(path.join(this.cacheDir, entry.name)).catch(() => undefined)
        remaining -= 1
        bytes -= entry.size
      }
    } catch {
      // ignore eviction error
    }
  }
}

export function isYoutubeCacheDirSyncAvailable(dir: string | undefined): boolean {
  if (!dir) return false
  try {
    return fs.existsSync(dir) || path.isAbsolute(dir)
  } catch {
    return false
  }
}
