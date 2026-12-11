/**
 * ChatImageService - 聊天图片服务
 *
 * 提供图片持久化、加载和清理功能，使用依赖注入替代直接 prisma 访问。
 */

import type { PrismaClient } from '@prisma/client'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { Prisma } from '@prisma/client'
import {
  CHAT_IMAGE_STORAGE_ROOT,
  CHAT_IMAGE_DEFAULT_RETENTION_DAYS,
} from '../../config/storage'
import { BackendLogger as log } from '../../utils/logger'

type IncomingImage = { data: string; mime: string }

const CLEANUP_INTERVAL_MS = 60 * 60 * 1000
const MIGRATION_HINT =
  '请在部署环境内执行 `npx prisma migrate deploy --schema prisma/schema.prisma` 或等效命令，确保 message_attachments 表已创建。'

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/jpg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/heic': 'heic',
  'image/heif': 'heif',
}

// 直接定义扩展名到 MIME 类型的映射，确保使用标准 MIME 类型
const EXT_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg', // 标准 MIME 类型，而非 image/jpg
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
  heic: 'image/heic',
  heif: 'image/heif',
}

function getExtFromMime(mime: string): string {
  const key = mime.toLowerCase()
  if (MIME_EXT[key]) return MIME_EXT[key]
  if (key.startsWith('image/')) {
    const fallback = key.split('/')[1]
    if (fallback) return fallback.replace(/[^a-z0-9]+/g, '')
  }
  return 'bin'
}

function resolveMimeFromExt(ext: string): string {
  const normalized = ext.replace(/^\./, '').toLowerCase()
  if (EXT_MIME[normalized]) return EXT_MIME[normalized]
  if (normalized) return `image/${normalized}`
  return 'application/octet-stream'
}

function normalizeRelativePath(parts: string[]): string {
  return parts.join('/').replace(/\/{2,}/g, '/')
}

async function ensureDir(dir: string) {
  await fs.mkdir(dir, { recursive: true })
}

async function deleteFileQuietly(filePath: string) {
  try {
    await fs.unlink(filePath)
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      log.warn('[chat-image-service] failed to delete', filePath, error)
    }
  }
}

function isMessageAttachmentTableMissing(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2021' &&
    (error.meta?.modelName === 'MessageAttachment' ||
      error.meta?.table === 'main.message_attachments' ||
      error.meta?.table === 'message_attachments')
  )
}

export interface ChatImageServiceDeps {
  prisma: PrismaClient
  storageRoot?: string
  generatedImageStorage?: {
    cleanupExpired: (retentionDays: number) => Promise<void>
  }
}

export interface PersistOptions {
  sessionId: number
  messageId: number
  userId: number
  clientMessageId?: string | null
  skipValidation?: boolean
}

/**
 * 按相对路径读取单张历史图片的结果。
 *
 * 区分「不可用」与「体积超预算」：前者不消耗上下文图片预算，后者算作被跳过的图片，
 * 调用方据此决定是否补一条降级提示，避免静默丢图。
 */
export type LoadedChatImageResult =
  | { status: 'loaded'; image: IncomingImage; byteLength: number }
  | { status: 'too_large'; byteLength: number }
  | { status: 'missing' }

export interface LoadImageOptions {
  /** 本次允许读取的最大字节数；超过则返回 too_large，不把整张图读进内存。 */
  maxBytes?: number
}

export class ChatImageService {
  private prisma: PrismaClient
  private storageRoot: string
  private generatedImageStorage?: ChatImageServiceDeps['generatedImageStorage']
  private lastCleanupAt = 0
  private cleanupInFlight: Promise<void> | null = null
  private attachmentUnavailable = false
  private warningPrinted = false

  constructor(deps: ChatImageServiceDeps) {
    this.prisma = deps.prisma
    this.storageRoot = deps.storageRoot ?? CHAT_IMAGE_STORAGE_ROOT
    this.generatedImageStorage = deps.generatedImageStorage
  }

  /**
   * 把相对路径解析为存储根内的绝对路径。
   * 越界（空路径、`..`、绝对路径）一律返回 null：附件路径来自数据库，
   * 但仍按不可信输入处理，避免读/删到存储根之外的文件。
   */
  private resolveContainedPath(relativePath: string): string | null {
    const normalized = (relativePath || '').trim()
    // 绝对路径在 join 前就拒绝：posix 风格绝对路径（/etc/passwd）在 Windows 上
    // 单独用 path.isAbsolute 识别不到，仍会被拼进根目录。
    if (!normalized || path.isAbsolute(normalized) || path.posix.isAbsolute(normalized)) {
      return null
    }
    const absolute = path.join(this.storageRoot, normalized)
    const containedPath = path.relative(this.storageRoot, absolute)
    if (
      containedPath === '' ||
      containedPath === '..' ||
      containedPath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(containedPath)
    ) {
      return null
    }
    return absolute
  }

  private async deleteStoredAttachment(relativePath: string): Promise<void> {
    const absolute = this.resolveContainedPath(relativePath)
    if (!absolute) return
    await deleteFileQuietly(absolute)
  }

  private handleTableMissing(context: string, error: unknown): boolean {
    if (!isMessageAttachmentTableMissing(error)) {
      return false
    }
    this.attachmentUnavailable = true
    if (!this.warningPrinted) {
      console.warn(`[${context}] message_attachments 表不存在，已跳过图片元数据操作。${MIGRATION_HINT}`)
      this.warningPrinted = true
    }
    return true
  }

  async persistImages(
    images: IncomingImage[] | undefined,
    opts: PersistOptions,
  ): Promise<string[]> {
    if (!images || images.length === 0) return []

    await ensureDir(this.storageRoot)

    const now = new Date()
    const year = now.getUTCFullYear().toString()
    const month = String(now.getUTCMonth() + 1).padStart(2, '0')
    const day = String(now.getUTCDate()).padStart(2, '0')

    const relativePaths: string[] = []

    for (let index = 0; index < images.length; index += 1) {
      const { data, mime } = images[index]
      if (!data || !mime) continue

      try {
        const ext = getExtFromMime(mime)
        const uuid = crypto.randomUUID()
        const fileName = `${opts.sessionId}-${opts.messageId}-${uuid}.${ext}`
        const relative = normalizeRelativePath([year, month, day, fileName])
        const absolute = path.join(this.storageRoot, relative)
        await ensureDir(path.dirname(absolute))
        const buffer = Buffer.from(data, 'base64')
        await fs.writeFile(absolute, buffer)
        relativePaths.push(relative)
      } catch (error) {
        log.error('[chat-image-service] failed to persist image', {
          sessionId: opts.sessionId,
          messageId: opts.messageId,
          error,
        })
      }
    }

    if (relativePaths.length > 0) {
      if (this.attachmentUnavailable) {
        return relativePaths
      }

      try {
        await this.prisma.messageAttachment.deleteMany({ where: { messageId: opts.messageId } })
        await this.prisma.messageAttachment.createMany({
          data: relativePaths.map((relative) => ({
            messageId: opts.messageId,
            relativePath: relative,
          })),
        })
      } catch (error) {
        if (!this.handleTableMissing('persistImages', error)) {
          log.error('[chat-image-service] failed to sync metadata', {
            sessionId: opts.sessionId,
            messageId: opts.messageId,
            error,
          })
        }
      }
    }

    return relativePaths
  }

  async loadImages(messageId: number): Promise<IncomingImage[]> {
    if (this.attachmentUnavailable) return []

    try {
      const attachments = await this.prisma.messageAttachment.findMany({
        where: { messageId },
        select: { relativePath: true },
      })
      if (!attachments.length) return []

      const images: IncomingImage[] = []
      for (const attachment of attachments) {
        const relative = attachment.relativePath
        const absolute = this.resolveContainedPath(relative)
        if (!absolute) continue
        try {
          const buffer = await fs.readFile(absolute)
          const mime = resolveMimeFromExt(path.extname(relative))
          images.push({ data: buffer.toString('base64'), mime })
        } catch (error) {
          log.warn('[chat-image-service] failed to read attachment', {
            messageId,
            relativePath: relative,
            error,
          })
        }
      }
      return images
    } catch (error) {
      if (!this.handleTableMissing('loadImages', error)) {
        log.error('[chat-image-service] failed to load attachments', { messageId, error })
      }
    }
    return []
  }

  /**
   * 按附件相对路径读取单张历史图片。
   *
   * 供多轮上下文回放使用：历史消息的图片路径已经在列表查询里拿到，只在真正需要回放时才读盘，
   * 并由调用方传入剩余预算，先用 stat 判断体积，超预算的图片不进内存。
   */
  async loadImageByRelativePath(
    relativePath: string,
    options: LoadImageOptions = {},
  ): Promise<LoadedChatImageResult> {
    const absolute = this.resolveContainedPath(relativePath)
    if (!absolute) return { status: 'missing' }

    const maxBytes = options.maxBytes
    const exceedsBudget = (byteLength: number) =>
      typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 0 && byteLength > maxBytes

    try {
      const stat = await fs.stat(absolute)
      if (!stat.isFile()) return { status: 'missing' }
      if (exceedsBudget(stat.size)) {
        return { status: 'too_large', byteLength: stat.size }
      }
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        log.warn('[chat-image-service] failed to stat attachment', { relativePath, error })
      }
      return { status: 'missing' }
    }

    try {
      const buffer = await fs.readFile(absolute)
      // stat 与 read 之间文件可能被清理，读回后再校验一次体积。
      if (exceedsBudget(buffer.byteLength)) {
        return { status: 'too_large', byteLength: buffer.byteLength }
      }
      return {
        status: 'loaded',
        image: {
          data: buffer.toString('base64'),
          mime: resolveMimeFromExt(path.extname(relativePath)),
        },
        byteLength: buffer.byteLength,
      }
    } catch (error: any) {
      if (error?.code !== 'ENOENT') {
        log.warn('[chat-image-service] failed to read attachment', { relativePath, error })
      }
      return { status: 'missing' }
    }
  }

  /**
   * 清理过期聊天图片。
   *
   * 保留天数契约：0 表示永久保留（跳过清理），正数按天计算截止线，
   * 非法值回落到部署默认天数。与 battleRetentionDays 的 0 语义一致。
   */
  async cleanupExpired(retentionDays: number): Promise<void> {
    const effectiveDays =
      Number.isFinite(retentionDays) && retentionDays >= 0
        ? retentionDays
        : CHAT_IMAGE_DEFAULT_RETENTION_DAYS

    if (effectiveDays === 0) return

    if (this.cleanupInFlight) {
      return this.cleanupInFlight
    }

    const now = Date.now()
    if (now - this.lastCleanupAt < CLEANUP_INTERVAL_MS) return

    const run = (async () => {
      this.lastCleanupAt = now
      const cutoff = new Date(now - effectiveDays * 24 * 60 * 60 * 1000)

      if (!this.attachmentUnavailable) {
        try {
          const expiredAttachments = await this.prisma.messageAttachment.findMany({
            where: {
              message: {
                createdAt: { lt: cutoff },
              },
            },
            select: { id: true, relativePath: true },
          })

          if (expiredAttachments.length > 0) {
            for (const attachment of expiredAttachments) {
              await this.deleteStoredAttachment(attachment.relativePath)
            }

            await this.prisma.messageAttachment.deleteMany({
              where: { id: { in: expiredAttachments.map((a) => a.id) } },
            })
          }
        } catch (error) {
          if (!this.handleTableMissing('cleanupExpired', error)) {
            log.warn('[chat-image-service] failed to remove expired metadata', error)
          }
        }
      }

      if (this.generatedImageStorage) {
        await this.generatedImageStorage.cleanupExpired(effectiveDays).catch((error) => {
          log.warn('[chat-image-service] failed to cleanup expired generated images', error)
        })
      }
    })()

    this.cleanupInFlight = run
    try {
      await run
    } finally {
      if (this.cleanupInFlight === run) {
        this.cleanupInFlight = null
      }
    }
  }

  async deleteForSessions(sessionIds: number[]): Promise<void> {
    if (this.attachmentUnavailable) {
      return
    }
    const uniqueIds = Array.from(new Set(sessionIds.filter((id) => Number.isInteger(id))))
    if (uniqueIds.length === 0) return

    try {
      const attachments = await this.prisma.messageAttachment.findMany({
        where: {
          message: {
            sessionId: { in: uniqueIds },
          },
        },
        select: { id: true, relativePath: true },
      })

      if (attachments.length === 0) return

      for (const attachment of attachments) {
        await this.deleteStoredAttachment(attachment.relativePath)
      }

      await this.prisma.messageAttachment.deleteMany({
        where: { id: { in: attachments.map((item) => item.id) } },
      })
    } catch (error) {
      if (!this.handleTableMissing('deleteForSessions', error)) {
        log.warn('[chat-image-service] failed to remove attachments', error)
      }
    }
  }

  /**
   * 重置清理间隔（用于测试）
   */
  resetCleanupInterval(): void {
    this.lastCleanupAt = 0
  }
}
