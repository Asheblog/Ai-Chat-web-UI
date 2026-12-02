/**
 * 文档服务
 * 处理文档上传、解析、分块、embedding 存储的完整流程
 */

import { Prisma, PrismaClient, Document, DocumentChunk } from '@prisma/client'
import path from 'path'
import fs from 'fs/promises'
import crypto from 'crypto'
import { v4 as uuidv4 } from 'uuid'

import { loadDocument, loadDocumentStream, isSupportedMimeType } from '../../modules/document/loaders'
import type { DocumentContent } from '../../modules/document/loaders'
import { extractPdfTextWithOcr } from '../../modules/document/loaders/pdf-ocr'
import {
  iterateTextChunks,
  iteratePageAwareChunks,
  estimateTokenCount,
  getSmartChunkingConfig,
  extractAnchor,
  type TextChunk,
  type PageContent,
  type PageAwareTextChunk,
} from './chunking-service'
import { EmbeddingService, type EmbeddingConfig } from './embedding-service'
import { type VectorDBClient, type VectorItem } from '../../modules/document/vector'
import type { DocumentSectionService, SectionTreeNode } from './section-service'
import type { ChunkWithMetadata, PDFOutlineItem } from '../../modules/document/structure/types'
import { createLogger } from '../../utils/logger'
import { resolvePdfChunkResumeIndex } from './pdf-chunk-index'
import {
  documentWorkspaceBridgeService as defaultDocumentWorkspaceBridgeService,
  type DocumentWorkspaceBridgeService,
} from './document-workspace-bridge-service'

const log = createLogger('Document')

class DocumentRemovedError extends Error {
  constructor() {
    super('Document removed')
    this.name = 'DocumentRemovedError'
  }
}

export interface DocumentServiceConfig {
  /**
   * 文档存储目录
   */
  storageDir: string

  /**
   * 最大文件大小（字节）
   */
  maxFileSize: number

  /**
   * 分块大小
   */
  chunkSize: number

  /**
   * 分块重叠
   */
  chunkOverlap: number

  /**
   * 文档过期天数（null 表示不过期）
   */
  retentionDays: number | null

  /**
   * 最大页数限制（0 表示不限制，默认 200）
   * 用于防止超大 PDF 导致服务器崩溃
   */
  maxPages?: number

  /**
   * 启用 OCR 降级处理（扫描 PDF）
   */
  ocrFallbackEnabled?: boolean

  /**
   * OCR 命令（默认 ocrmypdf）
   */
  ocrCommand?: string

  /**
   * OCR 语言（默认 eng）
   */
  ocrLanguage?: string
}

export interface UploadResult {
  documentId: number
  filename: string
  originalName: string
  status: 'pending' | 'processing' | 'ready' | 'error'
}

export interface DocumentTOCNode {
  title: string
  path: string
  level: number
  startPage: number | null
  endPage: number | null
  children?: DocumentTOCNode[]
}

export interface DocumentOverview {
  id: number
  name: string
  pageCount: number
  chunkCount: number
  hasPageInfo: boolean
  status: string
  summary: string | null
  toc: DocumentTOCNode[] | null
  documentType: 'code' | 'table' | 'report' | 'contract' | 'general'
}

export interface DocumentContentResult {
  documentId: number
  documentName: string
  pageCount: number
  sampleMode: 'full' | 'summary' | 'headings'
  pages: Array<{
    pageNumber: number | null
    content: string
  }>
  truncated: boolean
  note?: string
}

export interface ProcessingProgress {
  stage: 'parsing' | 'chunking' | 'embedding' | 'storing' | 'done' | 'error'
  progress: number // 0-100
  message: string
  error?: string
}

export type ProgressCallback = (progress: ProcessingProgress) => void

export class DocumentService {
  private prisma: PrismaClient
  private vectorDB: VectorDBClient
  private embeddingService: EmbeddingService
  private config: DocumentServiceConfig
  private sectionService: DocumentSectionService | null = null
  private bridgeService: Pick<DocumentWorkspaceBridgeService, 'removeDocumentBridge'>

  constructor(
    prisma: PrismaClient,
    vectorDB: VectorDBClient,
    embeddingService: EmbeddingService,
    config: DocumentServiceConfig,
    bridgeService: Pick<DocumentWorkspaceBridgeService, 'removeDocumentBridge'> = defaultDocumentWorkspaceBridgeService,
  ) {
    this.prisma = prisma
    this.vectorDB = vectorDB
    this.embeddingService = embeddingService
    this.config = config
    this.bridgeService = bridgeService
  }

  /**
   * 设置章节服务（可选注入，用于文档结构提取）
   */
  setSectionService(sectionService: DocumentSectionService): void {
    this.sectionService = sectionService
  }

  /**
   * 上传文档
   */
  async uploadDocument(
    file: {
      buffer: Buffer
      originalName: string
      mimeType: string
    },
    userId?: number,
    anonymousKey?: string
  ): Promise<UploadResult> {
    // 验证文件大小
    if (file.buffer.length > this.config.maxFileSize) {
      throw new Error(
        `File too large. Maximum size is ${Math.round(this.config.maxFileSize / 1024 / 1024)}MB`
      )
    }

    // 明确不支持旧版 Word .doc
    const extLower = path.extname(file.originalName || '').toLowerCase()
    if (extLower === '.doc') {
      throw new Error('仅支持 DOCX，请先将 .doc 转为 .docx 再上传')
    }

    // 验证文件类型
    if (!isSupportedMimeType(file.mimeType)) {
      throw new Error(`Unsupported file type: ${file.mimeType}`)
    }

    // 生成文件名和路径
    const ext = path.extname(file.originalName) || ''
    const filename = `${uuidv4()}${ext}`
    const filePath = path.join(this.config.storageDir, filename)

    // 计算文件哈希
    const contentHash = crypto.createHash('sha256').update(file.buffer).digest('hex')

    // 确保存储目录存在
    await fs.mkdir(this.config.storageDir, { recursive: true })

    // 保存文件
    await fs.writeFile(filePath, file.buffer)

    // 计算过期时间
    const expiresAt = this.config.retentionDays
      ? new Date(Date.now() + this.config.retentionDays * 24 * 60 * 60 * 1000)
      : null

    // 创建数据库记录
    const document = await this.prisma.document.create({
      data: {
        userId,
        anonymousKey,
        filename,
        originalName: file.originalName,
        mimeType: file.mimeType,
        fileSize: file.buffer.length,
        filePath,
        status: 'pending',
        processingStage: 'pending',
        processingProgress: 0,
        contentHash,
        collectionName: `doc_${uuidv4().replace(/-/g, '')}`,
        expiresAt,
      },
    })

    // 创建处理任务（由 worker 消费）
    try {
      await this.prisma.documentProcessingJob.create({
        data: {
          documentId: document.id,
          status: 'pending',
        },
      })
    } catch (e) {
      // 若创建任务失败，标记文档为 error，避免前端一直 pending
      const msg = e instanceof Error ? e.message : 'Failed to enqueue document'
      await this.prisma.document.update({
        where: { id: document.id },
        data: { status: 'error', errorMessage: msg, processingStage: 'error', processingProgress: 0 },
      })
      throw e
    }

    return {
      documentId: document.id,
      filename: document.filename,
      originalName: document.originalName,
      status: document.status as UploadResult['status'],
    }
  }

  /**
   * 处理文档（解析、分块、embedding）
   * 使用流式处理减少内存占用，支持大型 PDF
   */
  async processDocument(
    documentId: number,
    onProgress?: ProgressCallback,
    jobId?: number
  ): Promise<void> {
    const cancelJobIfNeeded = async () => {
      if (!jobId) return
      await this.prisma.documentProcessingJob.updateMany({
        where: {
          id: jobId,
          status: { in: ['pending', 'running', 'retrying'] },
        },
        data: {
          status: 'canceled',
          lastError: 'Document deleted',
          lockedAt: null,
          nextRunAt: null,
        },
      })
    }

    const handleDocumentMissing = async () => {
      await cancelJobIfNeeded()
      throw new DocumentRemovedError()
    }

    const updateDocumentSafely = async (data: Prisma.DocumentUpdateManyMutationInput) => {
      const result = await this.prisma.document.updateMany({
        where: { id: documentId },
        data,
      })
      if (result.count === 0) {
        await handleDocumentMissing()
      }
    }

    const report = async (progress: ProcessingProgress) => {
      if (onProgress) {
        onProgress(progress)
      }
      // 持久化进度（worker 可据此展示/自愈）
      try {
        await updateDocumentSafely({
          processingStage: progress.stage,
          processingProgress: Math.max(0, Math.min(100, progress.progress)),
          processingHeartbeatAt: new Date(),
        })
      } catch (error) {
        if (error instanceof DocumentRemovedError) {
          throw error
        }
        // 忽略进度更新错误，不影响主流程
      }
    }

    try {
      const checkCanceled = async () => {
        if (!jobId) return
        const job = await this.prisma.documentProcessingJob.findUnique({ where: { id: jobId } })
        if (job?.status === 'canceled') {
          throw new Error('Document processing canceled')
        }
      }

      // 更新状态为处理中
      await updateDocumentSafely({
        status: 'processing',
        processingStage: 'parsing',
        processingProgress: 0,
        processingStartedAt: new Date(),
        processingHeartbeatAt: new Date(),
        processingFinishedAt: null,
      })

      const document = await this.prisma.document.findUnique({
        where: { id: documentId },
      })

      if (!document) {
        throw new Error('Document not found')
      }

      const chunkingConfig = this.resolveChunkingConfig(document)

      // 获取配置
      const maxPages = this.config.maxPages ?? 200
      const embeddingConfig = this.embeddingService.getConfig()
      // 每次传给 embedding 服务的文本数量 = batchSize × concurrency，以充分利用并发
      const batchSize = Math.max(1, Math.floor((embeddingConfig.batchSize || 1) * (embeddingConfig.concurrency || 1)))

      // 断点续跑：跳过已存在的 chunks
      const existingChunkCount = await this.prisma.documentChunk.count({ where: { documentId } })
      const startIndex = existingChunkCount

      // 统计变量
      let totalChunksProcessed = startIndex
      let totalChars = 0
      let processedChars = 0
      let totalPages = 0
      let processedPages = 0
      let hasPageInfo = false
      let wasTruncated = false
      let pdfOutline: PDFOutlineItem[] | null = null
      let ocrFallbackError: string | null = null
      let actualEmbeddingDimension: number | undefined
      let reusedFromDocumentId: number | undefined

      // 批处理缓冲区
      let batchChunks: (TextChunk | PageAwareTextChunk)[] = []
      let batchTexts: string[] = []
      let parsedPdfChunkIndex = 0

      // 刷新批次
      const flushBatch = async () => {
        if (batchTexts.length === 0) return
        await checkCanceled()

        await report({
          stage: 'embedding',
          progress: 30 + Math.floor(60 * (processedPages / Math.max(1, maxPages))),
          message: `正在生成 embedding (${totalChunksProcessed + batchTexts.length} 块)...`,
        })

        const embeddings = await this.embeddingService.embedBatch(batchTexts)

        if (!embeddings || embeddings.length !== batchTexts.length) {
          throw new Error(`Embedding count mismatch: expected ${batchTexts.length}, got ${embeddings?.length ?? 0}`)
        }

        for (let i = 0; i < embeddings.length; i++) {
          if (!embeddings[i] || !Array.isArray(embeddings[i]) || embeddings[i].length === 0) {
            log.error(`Invalid embedding at index ${i}:`, embeddings[i])
            throw new Error(`Invalid embedding at chunk ${batchChunks[i].index}: embedding is missing or empty`)
          }
        }
        if (actualEmbeddingDimension === undefined && embeddings[0]?.length) {
          actualEmbeddingDimension = embeddings[0].length
        }

        const vectorItems: VectorItem[] = batchChunks.map((chunk, i) => ({
          id: `${documentId}_${chunk.index}`,
          text: chunk.content,
          vector: embeddings[i],
          metadata: {
            documentId,
            chunkIndex: chunk.index,
            ...chunk.metadata,
          },
        }))

        await this.vectorDB.insert(document.collectionName!, vectorItems)

        const chunkRecords = batchChunks.map((chunk) => {
          const pageNumber =
            typeof chunk.metadata.pageNumber === 'number' ? chunk.metadata.pageNumber : null
          const pageStart =
            typeof chunk.metadata.pageStart === 'number'
              ? chunk.metadata.pageStart
              : pageNumber
          const pageEnd =
            typeof chunk.metadata.pageEnd === 'number'
              ? chunk.metadata.pageEnd
              : pageNumber

          return {
            documentId,
            chunkIndex: chunk.index,
            content: chunk.content,
            tokenCount: estimateTokenCount(chunk.content),
            pageNumber,
            pageStart,
            pageEnd,
            metadata: JSON.stringify(chunk.metadata),
            vectorId: `${documentId}_${chunk.index}`,
          }
        })

        await this.persistChunkRecords(chunkRecords)

        totalChunksProcessed += batchChunks.length
        batchChunks = []
        batchTexts = []

        await report({
          stage: 'storing',
          progress: 30 + Math.floor(60 * (processedPages / Math.max(1, maxPages))),
          message: '正在存储到向量数据库...',
        })
      }

      // 相同 owner + contentHash + 同 embedding 模型 + 同分块配置时复用既有向量，避免重复解析与 embedding
      const reusedSummary =
        startIndex === 0 && document.contentHash && document.collectionName
          ? await this.tryReuseExistingDocumentEmbeddings({
              document,
              embeddingConfig,
              chunkingConfig,
              maxPages,
              batchSize,
              checkCanceled,
              report,
            })
          : null

      if (reusedSummary) {
        totalChunksProcessed = reusedSummary.chunkCount
        totalPages = reusedSummary.totalPages
        processedPages = reusedSummary.processedPages
        totalChars = reusedSummary.totalChars
        hasPageInfo = reusedSummary.hasPageInfo
        wasTruncated = reusedSummary.wasTruncated
        actualEmbeddingDimension = reusedSummary.embeddingDimension
        reusedFromDocumentId = reusedSummary.reusedFromDocumentId
      }

      // 检查文档类型是否支持流式处理（目前只有 PDF 支持）
      const isPdf = document.mimeType === 'application/pdf'

      if (!reusedSummary && isPdf) {
        // 使用流式处理 PDF
        await report({ stage: 'parsing', progress: 10, message: '正在流式解析文档...' })

        const streamResult = await loadDocumentStream(
          document.filePath,
          document.mimeType,
          {
            maxPages,
            onPage: async (content: DocumentContent, pageIndex: number) => {
              await checkCanceled()
              processedPages++

              // 对每页内容进行分块
              const pageText = content.pageContent
              if (!pageText.trim()) return

              totalChars += pageText.length

              // 使用按页分块策略
              const pageContent: PageContent = {
                pageContent: pageText,
                pageNumber: content.metadata.pageNumber || pageIndex + 1,
                metadata: content.metadata,
              }

              hasPageInfo = true
              for (const chunk of iteratePageAwareChunks([pageContent], {
                chunkSize: chunkingConfig.chunkSize,
                chunkOverlap: chunkingConfig.chunkOverlap,
                separators: chunkingConfig.separators,
              })) {
                const resumeIndex = resolvePdfChunkResumeIndex(parsedPdfChunkIndex++, startIndex)
                if (resumeIndex.skip) {
                  processedChars += chunk.content.length
                  continue
                }

                const adjustedChunk: PageAwareTextChunk = {
                  ...chunk,
                  index: resumeIndex.index,
                }

                batchChunks.push(adjustedChunk)
                batchTexts.push(adjustedChunk.content)
                processedChars += adjustedChunk.content.length

                if (batchTexts.length >= batchSize) {
                  await flushBatch()
                }
              }

              // 更新进度
              await report({
                stage: 'chunking',
                progress: 20 + Math.floor(10 * (processedPages / Math.max(1, maxPages))),
                message: `正在处理第 ${processedPages} 页...`,
              })
            },
          }
        )

        totalPages = streamResult.totalPages
        wasTruncated = streamResult.skipped
        if (Array.isArray(streamResult.outline)) {
          pdfOutline = streamResult.outline as PDFOutlineItem[]
        }
      } else if (!reusedSummary) {
        // 非 PDF 使用传统全量加载
        await report({ stage: 'parsing', progress: 10, message: '正在解析文档...' })
        const contents = await loadDocument(document.filePath, document.mimeType)

        if (contents.length === 0) {
          throw new Error('No content extracted from document')
        }

        totalPages = contents.length
        const hasPageInfoInDoc = contents.some((c) => typeof c.metadata.pageNumber === 'number')
        hasPageInfo = hasPageInfoInDoc
        const fullText = contents.map((c) => c.pageContent).join('\n\n')
        totalChars = fullText.length

        await report({ stage: 'chunking', progress: 25, message: '正在分块并生成 embedding...' })

        if (hasPageInfoInDoc) {
          const pages: PageContent[] = contents
            .filter((c) => typeof c.metadata.pageNumber === 'number')
            .map((c) => ({
              pageContent: c.pageContent,
              pageNumber: c.metadata.pageNumber as number,
              metadata: c.metadata,
            }))

          for (const chunk of iteratePageAwareChunks(pages, {
            chunkSize: chunkingConfig.chunkSize,
            chunkOverlap: chunkingConfig.chunkOverlap,
            separators: chunkingConfig.separators,
          })) {
            if (chunk.index < startIndex) {
              processedChars += chunk.content.length
              continue
            }

            await checkCanceled()

            batchChunks.push(chunk)
            batchTexts.push(chunk.content)
            processedChars += chunk.content.length

            if (batchTexts.length >= batchSize) {
              await flushBatch()
            }
          }
        } else {
          for (const chunk of iterateTextChunks(fullText, {
            chunkSize: chunkingConfig.chunkSize,
            chunkOverlap: chunkingConfig.chunkOverlap,
            separators: chunkingConfig.separators,
          })) {
            if (chunk.index < startIndex) {
              processedChars = (chunk.metadata.endChar as number) || processedChars
              continue
            }

            await checkCanceled()

            batchChunks.push(chunk)
            batchTexts.push(chunk.content)
            processedChars = (chunk.metadata.endChar as number) || processedChars

            if (batchTexts.length >= batchSize) {
              await flushBatch()
            }
          }
        }
        processedPages = contents.length
      }

      await flushBatch()

      if (isPdf && totalChunksProcessed === startIndex && this.config.ocrFallbackEnabled) {
        await report({
          stage: 'parsing',
          progress: 28,
          message: '未检测到文字层，尝试 OCR 降级解析...',
        })

        try {
          const ocrContents = await extractPdfTextWithOcr(document.filePath, {
            command: this.config.ocrCommand,
            language: this.config.ocrLanguage,
            maxPages,
          })

          if (ocrContents.length > 0) {
            hasPageInfo = true

            for (const content of ocrContents) {
              await checkCanceled()
              processedPages++

              const pageText = content.pageContent
              if (!pageText.trim()) continue
              totalChars += pageText.length

              const pageContent: PageContent = {
                pageContent: pageText,
                pageNumber:
                  typeof content.metadata.pageNumber === 'number'
                    ? content.metadata.pageNumber
                    : processedPages,
                metadata: content.metadata,
              }

              for (const chunk of iteratePageAwareChunks([pageContent], {
                chunkSize: chunkingConfig.chunkSize,
                chunkOverlap: chunkingConfig.chunkOverlap,
                separators: chunkingConfig.separators,
              })) {
                const resumeIndex = resolvePdfChunkResumeIndex(parsedPdfChunkIndex++, startIndex)
                if (resumeIndex.skip) {
                  processedChars += chunk.content.length
                  continue
                }

                const adjustedChunk: PageAwareTextChunk = {
                  ...chunk,
                  index: resumeIndex.index,
                  metadata: {
                    ...chunk.metadata,
                    ocr: true,
                  },
                }

                batchChunks.push(adjustedChunk)
                batchTexts.push(adjustedChunk.content)
                processedChars += adjustedChunk.content.length

                if (batchTexts.length >= batchSize) {
                  await flushBatch()
                }
              }
            }

            await flushBatch()
          }
        } catch (ocrError) {
          ocrFallbackError =
            ocrError instanceof Error ? ocrError.message : String(ocrError)
          log.warn('[DocumentService] OCR fallback failed', {
            documentId,
            error: ocrFallbackError,
          })
        }
      }

      if (totalChunksProcessed === 0) {
        // 根据文档类型给出更友好的错误提示
        if (isPdf) {
          const ocrHint = this.config.ocrFallbackEnabled
            ? ocrFallbackError
              ? `\n\nOCR 降级失败：${ocrFallbackError}`
              : '\n\n已尝试 OCR 降级，但仍未提取到有效文本。'
            : '\n\n可在系统设置中开启 OCR 降级，自动处理扫描版 PDF。'
          throw new Error(
            '无法从PDF中提取文字内容。\n\n' +
            '可能的原因：\n' +
            '• 这是扫描件或图片转换的PDF（仅包含图片，无文字层）\n' +
            '• PDF文件已加密或损坏\n\n' +
            '解决方案：请使用OCR工具（如Adobe Acrobat、ABBYY FineReader等）将PDF转换为可搜索的文本PDF后重新上传。' +
            ocrHint
          )
        }
        throw new Error('No content extracted from document. The file may be empty or corrupted.')
      }

      // 章节结构提取（可选，如果已注入 sectionService）
      if (this.sectionService && totalChunksProcessed > 0) {
        try {
          await report({ stage: 'storing', progress: 95, message: '正在提取文档结构...' })
          
          // 从数据库读取所有 chunks 用于结构分析
          const allChunks = await this.prisma.documentChunk.findMany({
            where: { documentId },
            orderBy: { chunkIndex: 'asc' },
          })
          
          // 转换为 ChunkWithMetadata 格式
          const chunksForStructure: ChunkWithMetadata[] = allChunks.map((chunk: DocumentChunk) => {
            let meta: Record<string, unknown> = {}
            try {
              meta = typeof chunk.metadata === 'string'
                ? JSON.parse(chunk.metadata)
                : (chunk.metadata || {})
            } catch {
              meta = {}
            }
            
            return {
              chunkIndex: chunk.chunkIndex,
              content: chunk.content || '',
              pageNumber: typeof meta.pageNumber === 'number' ? meta.pageNumber : undefined,
              metadata: meta,
            }
          })
          
          // 提取并保存章节结构
          const structureResult = await this.sectionService.extractAndSave(
            documentId,
            chunksForStructure,
            pdfOutline && pdfOutline.length > 0 ? pdfOutline : null
          )
          
          log.info('[DocumentService] Section extraction completed', {
            documentId,
            sectionsFound: structureResult.totalSections,
            detectionMethod: structureResult.detectionMethod,
          })
        } catch (sectionError) {
          // 章节提取失败不应影响文档处理的成功状态
          log.warn('[DocumentService] Section extraction failed', {
            documentId,
            error: sectionError instanceof Error ? sectionError.message : String(sectionError),
          })
        }
      }

      // 更新文档状态
      const configDimension = this.embeddingService.getDimension()
      await updateDocumentSafely({
        status: 'ready',
        processingStage: 'done',
        processingProgress: 100,
        processingFinishedAt: new Date(),
        chunkCount: totalChunksProcessed,
        metadata: JSON.stringify({
          pageCount: totalPages,
          processedPages,
          charCount: totalChars,
          wordCount: Math.floor(totalChars / 5), // 估算
          truncated: wasTruncated,
          maxPagesLimit: wasTruncated ? maxPages : undefined,
          hasPageInfo,
          embeddingEngine: embeddingConfig.engine,
          embeddingModel: embeddingConfig.model,
          embeddingDimension: actualEmbeddingDimension ?? configDimension,
          // 记录配置声明的维度，供后续同内容复用向量时的兼容性守卫（见 tryReuseExistingDocumentEmbeddings）
          embeddingConfigDimension: configDimension,
          chunkSize: chunkingConfig.chunkSize,
          chunkOverlap: chunkingConfig.chunkOverlap,
          ...(reusedFromDocumentId !== undefined ? { reusedFromDocumentId } : {}),
        }),
      })

      const truncateMsg = wasTruncated
        ? ` (已截断，仅处理前 ${maxPages} 页，共 ${totalPages} 页)`
        : ''
      await report({ stage: 'done', progress: 100, message: `处理完成${truncateMsg}` })
    } catch (error) {
      if (error instanceof DocumentRemovedError) {
        throw error
      }
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'

      await updateDocumentSafely({
        status: 'error',
        errorMessage,
        processingStage: 'error',
        processingProgress: 0,
        processingFinishedAt: new Date(),
      })

      await report({ stage: 'error', progress: 0, message: '处理失败', error: errorMessage })
      throw error
    }
  }

  /**
   * 将文档附加到会话
   */
  async attachToSession(documentId: number, sessionId: number): Promise<void> {
    await this.prisma.sessionDocument.upsert({
      where: {
        sessionId_documentId: { sessionId, documentId },
      },
      create: { sessionId, documentId },
      update: {},
    })

    // 更新文档访问时间
    await this.prisma.document.update({
      where: { id: documentId },
      data: {
        lastAccessedAt: new Date(),
        accessCount: { increment: 1 },
      },
    })
  }

  /**
   * 从会话移除文档
   */
  async detachFromSession(documentId: number, sessionId: number): Promise<void> {
    await this.prisma.sessionDocument.deleteMany({
      where: { sessionId, documentId },
    })
  }

  /**
   * 获取会话的所有文档
   */
  async getSessionDocuments(sessionId: number): Promise<Document[]> {
    const sessionDocs = await this.prisma.sessionDocument.findMany({
      where: { sessionId },
      include: { document: true },
    })

    return sessionDocs.map((sd) => sd.document)
  }

  /**
   * 获取会话文档概览（包含摘要与目录）
   */
  async getSessionDocumentOverview(sessionId: number): Promise<{
    documents: DocumentOverview[]
  }> {
    const sessionDocs = await this.prisma.sessionDocument.findMany({
      where: { sessionId },
      include: { document: true },
    })

    const documents: DocumentOverview[] = []

    for (const sd of sessionDocs) {
      const doc = sd.document
      const metadata = this.safeParseMetadata(doc.metadata)
      const pageCount =
        typeof metadata.pageCount === 'number' && metadata.pageCount > 0
          ? metadata.pageCount
          : await this.getMaxPageNumber(doc.id)
      const hasPageInfo =
        typeof metadata.hasPageInfo === 'boolean'
          ? metadata.hasPageInfo
          : await this.hasPageInfo(doc.id)

      const summary = await this.buildDocumentSummary(doc.id)
      const toc = await this.buildDocumentTOC(doc.id)

      documents.push({
        id: doc.id,
        name: doc.originalName,
        pageCount: pageCount || 1,
        chunkCount: doc.chunkCount || 0,
        hasPageInfo,
        status: doc.status,
        summary,
        toc,
        documentType: this.inferDocumentType(doc.originalName, doc.mimeType),
      })
    }

    return { documents }
  }

  /**
   * 获取会话文档ID列表（可选择仅 ready）
   */
  async getSessionDocumentIds(
    sessionId: number,
    options: { onlyReady?: boolean } = {}
  ): Promise<number[]> {
    const sessionDocs = await this.prisma.sessionDocument.findMany({
      where: {
        sessionId,
        ...(options.onlyReady
          ? {
              document: { status: 'ready' },
            }
          : {}),
      },
      select: { documentId: true },
    })
    return sessionDocs.map((sd) => sd.documentId)
  }

  /**
   * 检查会话是否有可用文档
   */
  async hasSessionDocuments(sessionId: number): Promise<boolean> {
    const count = await this.prisma.sessionDocument.count({
      where: {
        sessionId,
        document: { status: 'ready' },
      },
    })
    return count > 0
  }

  /**
   * 获取文档内容（按页/范围/页码列表）
   */
  async getDocumentContent(
    documentId: number,
    options: {
      pageNumber?: number
      startPage?: number
      endPage?: number
      pages?: number[]
      sampleMode?: 'full' | 'summary' | 'headings'
    } = {}
  ): Promise<DocumentContentResult | null> {
    const document = await this.prisma.document.findUnique({
      where: { id: documentId },
    })

    if (!document) return null

    const metadata = this.safeParseMetadata(document.metadata)
    const pageCount =
      typeof metadata.pageCount === 'number' && metadata.pageCount > 0
        ? metadata.pageCount
        : await this.getMaxPageNumber(documentId)
    const sampleMode = options.sampleMode || 'full'

    const maxRange = 10
    const requestedPages =
      Array.isArray(options.pages) && options.pages.length > 0
        ? options.pages.filter((p) => Number.isFinite(p) && p > 0).slice(0, maxRange)
        : null

    const resolvedRange =
      options.startPage && options.endPage && options.startPage > 0 && options.endPage >= options.startPage
        ? {
            start: options.startPage,
            end: Math.min(options.endPage, options.startPage + maxRange - 1),
          }
        : null

    const pageNumber = options.pageNumber && options.pageNumber > 0 ? options.pageNumber : null

    let chunks: Array<{ content: string; pageNumber: number | null }> = []

    if (pageNumber) {
      chunks = await this.fetchChunksByPage(documentId, [pageNumber])
    } else if (requestedPages) {
      chunks = await this.fetchChunksByPage(documentId, requestedPages)
    } else if (resolvedRange) {
      const rangePages = Array.from(
        { length: resolvedRange.end - resolvedRange.start + 1 },
        (_, idx) => resolvedRange.start + idx
      )
      chunks = await this.fetchChunksByPage(documentId, rangePages)
    }

    if (chunks.length === 0) {
      chunks = await this.fetchChunksByMetadataFallback(documentId, {
        pageNumber,
        pages: requestedPages,
        range: resolvedRange,
      })
    }

    if (chunks.length === 0) {
      const previewChunks = await this.prisma.documentChunk.findMany({
        where: { documentId },
        orderBy: { chunkIndex: 'asc' },
        take: 8,
      })
      chunks = previewChunks.map((chunk: any) => ({
        content: chunk.content || '',
        pageNumber: null,
      }))
    }

    const pageMap = new Map<number | null, string[]>()
    for (const chunk of chunks) {
      const pageKey = chunk.pageNumber ?? null
      if (!pageMap.has(pageKey)) {
        pageMap.set(pageKey, [])
      }
      pageMap.get(pageKey)!.push(chunk.content)
    }

    const orderedPages = Array.from(pageMap.entries()).sort((a, b) => {
      if (a[0] == null && b[0] == null) return 0
      if (a[0] == null) return 1
      if (b[0] == null) return -1
      return a[0] - b[0]
    })

    const MAX_CHARS = 50000
    let totalChars = 0
    let truncated = false

    const pages = orderedPages.map(([pageNum, contents]) => {
      let combined = contents.join('\n')
      if (totalChars + combined.length > MAX_CHARS) {
        combined = combined.slice(0, Math.max(0, MAX_CHARS - totalChars))
        truncated = true
      }
      totalChars += combined.length
      return {
        pageNumber: pageNum,
        content: this.applySampleMode(combined, sampleMode),
      }
    })

    const note =
      resolvedRange && options.endPage && options.endPage > resolvedRange.end
        ? `由于内容限制，仅返回第 ${resolvedRange.start}-${resolvedRange.end} 页`
        : undefined

    return {
      documentId: document.id,
      documentName: document.originalName,
      pageCount: pageCount || 1,
      sampleMode,
      pages,
      truncated,
      note,
    }
  }

  /**
   * 获取文档详情
   */
  async getDocument(documentId: number): Promise<Document | null> {
    return this.prisma.document.findUnique({
      where: { id: documentId },
    })
  }

  /**
   * 获取文档的所有 chunks
   */
  async getDocumentChunks(documentId: number): Promise<DocumentChunk[]> {
    return this.prisma.documentChunk.findMany({
      where: { documentId },
      orderBy: { chunkIndex: 'asc' },
    })
  }

  /**
   * 取消文档处理任务
   */
  async cancelProcessing(documentId: number): Promise<void> {
    await this.prisma.documentProcessingJob.updateMany({
      where: {
        documentId,
        status: { in: ['pending', 'running', 'retrying'] },
      },
      data: {
        status: 'canceled',
        lockedAt: null,
        nextRunAt: null,
      },
    })

    await this.prisma.document.updateMany({
      where: { id: documentId },
      data: {
        status: 'error',
        errorMessage: '用户已取消处理',
        processingStage: 'error',
        processingProgress: 0,
        processingFinishedAt: new Date(),
      },
    })
  }

  /**
   * 删除文档
   */
  async deleteDocument(documentId: number): Promise<void> {
    const document = await this.prisma.document.findUnique({
      where: { id: documentId },
    })

    if (!document) return
    const bridgeRelations = await this.collectSessionDocumentRelations([documentId])

    await this.prisma.documentProcessingJob.updateMany({
      where: {
        documentId,
        status: { in: ['pending', 'running', 'retrying'] },
      },
      data: {
        status: 'canceled',
        lastError: 'Document deleted',
        lockedAt: null,
        nextRunAt: null,
      },
    })

    // 删除向量数据
    if (document.collectionName) {
      try {
        await this.vectorDB.deleteCollection(document.collectionName)
      } catch {
        // 忽略向量数据库删除错误
      }
    }

    // 删除物理文件
    try {
      await fs.unlink(document.filePath)
      log.debug(`Deleted file: ${document.filePath}`)
    } catch (err) {
      // 文件可能已被删除或不存在，记录但不抛出错误
      log.warn(`Failed to delete file ${document.filePath}:`, err instanceof Error ? err.message : err)
    }

    // 删除数据库记录（级联删除 chunks 和 session_documents）
    await this.cleanupDocumentBridges(bridgeRelations)
    await this.prisma.document.delete({
      where: { id: documentId },
    })
  }

  /**
   * 批量删除文档
   * @param documentIds - 要删除的文档ID列表
   * @returns 成功删除的数量
   */
  async deleteDocuments(documentIds: number[]): Promise<{ deleted: number; failed: number }> {
    if (documentIds.length === 0) {
      return { deleted: 0, failed: 0 }
    }

    let deleted = 0
    let failed = 0

    // 获取所有要删除的文档
    const documents = await this.prisma.document.findMany({
      where: { id: { in: documentIds } },
    })
    const bridgeRelations = await this.collectSessionDocumentRelations(documentIds)

    await this.prisma.documentProcessingJob.updateMany({
      where: {
        documentId: { in: documentIds },
        status: { in: ['pending', 'running', 'retrying'] },
      },
      data: {
        status: 'canceled',
        lastError: 'Document deleted',
        lockedAt: null,
        nextRunAt: null,
      },
    })

    // 批量删除向量数据（不执行 VACUUM，最后统一执行）
    for (const document of documents) {
      if (document.collectionName) {
        try {
          await this.vectorDB.deleteCollection(document.collectionName, false) // 不单独 VACUUM
        } catch {
          // 忽略向量数据库删除错误
        }
      }
    }

    // 批量删除物理文件
    for (const document of documents) {
      try {
        await fs.unlink(document.filePath)
      } catch {
        // 忽略文件删除错误
      }
    }

    // 批量删除数据库记录
    try {
      await this.cleanupDocumentBridges(bridgeRelations)
      const result = await this.prisma.document.deleteMany({
        where: { id: { in: documentIds } },
      })
      deleted = result.count
    } catch (err) {
      log.error('Batch delete failed:', err)
      failed = documentIds.length
    }

    // 最后统一执行一次 VACUUM 释放空间
    if (deleted > 0) {
      try {
        // 通过 vectorDB 执行 VACUUM
        if ('vacuum' in this.vectorDB && typeof (this.vectorDB as any).vacuum === 'function') {
          (this.vectorDB as any).vacuum()
          log.debug(`Batch deleted ${deleted} documents and vacuumed`)
        }
      } catch (e) {
        log.warn('VACUUM after batch delete failed:', e)
      }
    }

    return { deleted, failed }
  }

  private async collectSessionDocumentRelations(
    documentIds: number[],
  ): Promise<Array<{ documentId: number; sessionId: number }>> {
    if (documentIds.length === 0) return []
    const relations = await this.prisma.sessionDocument.findMany({
      where: {
        documentId: { in: documentIds },
      },
      select: {
        documentId: true,
        sessionId: true,
      },
    })
    if (relations.length <= 1) return relations

    const dedup = new Map<string, { documentId: number; sessionId: number }>()
    for (const relation of relations) {
      dedup.set(`${relation.documentId}:${relation.sessionId}`, relation)
    }
    return Array.from(dedup.values())
  }

  private async cleanupDocumentBridges(
    relations: Array<{ documentId: number; sessionId: number }>,
  ): Promise<void> {
    if (relations.length === 0) return
    for (const relation of relations) {
      try {
        await this.bridgeService.removeDocumentBridge({
          sessionId: relation.sessionId,
          documentId: relation.documentId,
        })
      } catch (error) {
        log.warn('[DocumentService] bridge cleanup failed', {
          documentId: relation.documentId,
          sessionId: relation.sessionId,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  private decodeStoredVector(raw: unknown): number[] | null {
    if (Array.isArray(raw)) {
      if (raw.length > 0 && raw.every((n) => typeof n === 'number' && Number.isFinite(n))) {
        return raw as number[]
      }
      return null
    }
    if (Buffer.isBuffer(raw) || raw instanceof Uint8Array) {
      const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw)
      if (buf.byteLength === 0 || buf.byteLength % 4 !== 0) return null
      const view = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4)
      return view.length > 0 ? Array.from(view) : null
    }
    if (typeof raw === 'string') {
      try {
        const parsed = JSON.parse(raw)
        if (
          Array.isArray(parsed) &&
          parsed.length > 0 &&
          parsed.every((n) => typeof n === 'number' && Number.isFinite(n))
        ) {
          return parsed as number[]
        }
      } catch {
        return null
      }
    }
    return null
  }

  private async persistChunkRecords(
    chunkRecords: Array<{
      documentId: number
      chunkIndex: number
      content: string
      tokenCount: number
      pageNumber: number | null
      pageStart: number | null
      pageEnd: number | null
      metadata: string
      vectorId: string
    }>,
  ): Promise<void> {
    if (chunkRecords.length === 0) return
    const BATCH_LIMIT = 200
    for (let offset = 0; offset < chunkRecords.length; offset += BATCH_LIMIT) {
      const slice = chunkRecords.slice(offset, offset + BATCH_LIMIT)
      try {
        await this.prisma.documentChunk.createMany({ data: slice })
      } catch (e) {
        // SQLite 下 createMany 不支持 skipDuplicates；并发/断点续跑时也可能触发唯一键冲突
        if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2002') {
          for (const record of slice) {
            await this.prisma.documentChunk.upsert({
              where: {
                documentId_chunkIndex: { documentId: record.documentId, chunkIndex: record.chunkIndex },
              },
              create: record,
              update: {
                content: record.content,
                tokenCount: record.tokenCount,
                pageNumber: record.pageNumber,
                pageStart: record.pageStart,
                pageEnd: record.pageEnd,
                metadata: record.metadata,
                vectorId: record.vectorId,
              },
            })
          }
        } else {
          throw e
        }
      }
    }
  }

  private async readCollectionVectors(
    collectionName: string,
    vectorIds: string[],
  ): Promise<Map<string, number[]> | null> {
    if (vectorIds.length === 0) return null
    const clientAny = this.vectorDB as any

    if (typeof clientAny.getCollectionVectors === 'function') {
      const raw = await clientAny.getCollectionVectors(collectionName, vectorIds)
      if (raw instanceof Map) {
        const result = new Map<string, number[]>()
        for (const [k, v] of raw.entries()) {
          const decoded = this.decodeStoredVector(v)
          if (decoded) result.set(k, decoded)
        }
        return result
      }
      if (raw && typeof raw === 'object') {
        const result = new Map<string, number[]>()
        for (const [k, v] of Object.entries(raw)) {
          const decoded = this.decodeStoredVector(v)
          if (decoded) result.set(k, decoded)
        }
        return result
      }
      return null
    }

    const dataPath = typeof clientAny.getDataPath === 'function' ? clientAny.getDataPath() : null
    if (!dataPath || typeof dataPath !== 'string') return null

    const tableName = `vec_${collectionName.replace(/[^a-zA-Z0-9_]/g, '_')}`
    let db: any = null
    try {
      const mod: any = await import('better-sqlite3')
      const Database = mod?.default ?? mod
      db = new Database(dataPath, { readonly: true, fileMustExist: true })
      const exists = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?")
        .get(tableName)
      if (!exists) return null

      const result = new Map<string, number[]>()
      const QUERY_BATCH = 500
      for (let offset = 0; offset < vectorIds.length; offset += QUERY_BATCH) {
        const batchIds = vectorIds.slice(offset, offset + QUERY_BATCH)
        const placeholders = batchIds.map(() => '?').join(',')
        const rows = db
          .prepare(`SELECT id, vector FROM "${tableName}" WHERE id IN (${placeholders})`)
          .all(...batchIds) as Array<{ id: string; vector: unknown }>
        for (const row of rows) {
          const decoded = this.decodeStoredVector(row.vector)
          if (decoded) result.set(row.id, decoded)
        }
      }
      return result
    } catch (error) {
      log.debug('[DocumentService] Donor vector read failed, falling back to regular embedding', {
        collectionName,
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    } finally {
      try {
        db?.close?.()
      } catch {}
    }
  }

  private async tryReuseExistingDocumentEmbeddings(params: {
    document: Document
    embeddingConfig: EmbeddingConfig
    chunkingConfig: { chunkSize: number; chunkOverlap: number }
    maxPages: number
    batchSize: number
    checkCanceled: () => Promise<void>
    report: (progress: ProcessingProgress) => Promise<void>
  }): Promise<{
    chunkCount: number
    totalPages: number
    processedPages: number
    totalChars: number
    hasPageInfo: boolean
    wasTruncated: boolean
    embeddingDimension: number
    reusedFromDocumentId: number
  } | null> {
    const { document, embeddingConfig, chunkingConfig, maxPages, batchSize, checkCanceled, report } = params
    if (!document.contentHash || !document.collectionName) return null

    const ownerWhere =
      document.userId != null
        ? { userId: document.userId }
        : document.anonymousKey
          ? { anonymousKey: document.anonymousKey, userId: null }
          : null
    if (!ownerWhere) return null

    const donors = await this.prisma.document.findMany({
      where: {
        id: { not: document.id },
        contentHash: document.contentHash,
        status: 'ready',
        chunkCount: { gt: 0 },
        collectionName: { not: null },
        ...ownerWhere,
      },
      orderBy: [{ processingFinishedAt: 'desc' }, { id: 'desc' }],
      take: 10,
      select: {
        id: true,
        collectionName: true,
        chunkCount: true,
        metadata: true,
      },
    })
    if (donors.length === 0) return null

    const expectedConfigDimension = this.embeddingService.getDimension()

    for (const donor of donors) {
      if (!donor.collectionName) continue
      const donorMeta = this.safeParseMetadata(donor.metadata)
      if (donorMeta.embeddingEngine !== embeddingConfig.engine) continue
      if (donorMeta.embeddingModel !== embeddingConfig.model) continue
      if (donorMeta.chunkSize !== chunkingConfig.chunkSize) continue
      if (donorMeta.chunkOverlap !== chunkingConfig.chunkOverlap) continue
      if (
        typeof donorMeta.embeddingConfigDimension === 'number' &&
        expectedConfigDimension > 0 &&
        donorMeta.embeddingConfigDimension !== expectedConfigDimension
      ) {
        continue
      }

      const donorTruncated = donorMeta.truncated === true
      if (donorTruncated && donorMeta.maxPagesLimit !== maxPages) continue
      if (!donorTruncated && typeof donorMeta.pageCount === 'number' && donorMeta.pageCount > maxPages) {
        continue
      }

      await checkCanceled()
      const donorChunks = await this.prisma.documentChunk.findMany({
        where: { documentId: donor.id },
        orderBy: { chunkIndex: 'asc' },
      })
      if (donorChunks.length === 0) continue
      if (typeof donor.chunkCount === 'number' && donor.chunkCount > 0 && donorChunks.length !== donor.chunkCount) {
        continue
      }

      const vectorIds = donorChunks.map((chunk) => chunk.vectorId || `${donor.id}_${chunk.chunkIndex}`)
      const vectorMap = await this.readCollectionVectors(donor.collectionName, vectorIds)
      if (!vectorMap) continue

      const recordedDim =
        typeof donorMeta.embeddingDimension === 'number' && donorMeta.embeddingDimension > 0
          ? donorMeta.embeddingDimension
          : null
      let resolvedDim = recordedDim
      let validVectors = true
      const vectors: number[][] = []
      for (const vectorId of vectorIds) {
        const vec = vectorMap.get(vectorId)
        if (!vec || vec.length === 0) {
          validVectors = false
          break
        }
        if (resolvedDim === null) {
          resolvedDim = vec.length
        } else if (vec.length !== resolvedDim) {
          validVectors = false
          break
        }
        vectors.push(vec)
      }
      if (!validVectors || !resolvedDim) continue

      await report({
        stage: 'storing',
        progress: 60,
        message: `复用已有同模型向量缓存 (${donorChunks.length} 块)...`,
      })

      const vectorStep = Math.max(50, batchSize)
      for (let offset = 0; offset < donorChunks.length; offset += vectorStep) {
        await checkCanceled()
        const sliceChunks = donorChunks.slice(offset, offset + vectorStep)
        const items: VectorItem[] = sliceChunks.map((chunk, idx) => {
          const chunkMeta = this.safeParseMetadata(chunk.metadata)
          return {
            id: `${document.id}_${chunk.chunkIndex}`,
            text: chunk.content,
            vector: vectors[offset + idx],
            metadata: {
              ...chunkMeta,
              documentId: document.id,
              chunkIndex: chunk.chunkIndex,
            },
          }
        })
        await this.vectorDB.insert(document.collectionName, items)
      }

      const chunkRecords = donorChunks.map((chunk) => ({
        documentId: document.id,
        chunkIndex: chunk.chunkIndex,
        content: chunk.content,
        tokenCount: chunk.tokenCount,
        pageNumber: chunk.pageNumber,
        pageStart: chunk.pageStart,
        pageEnd: chunk.pageEnd,
        metadata: chunk.metadata || '{}',
        vectorId: `${document.id}_${chunk.chunkIndex}`,
      }))
      await this.persistChunkRecords(chunkRecords)

      const fallbackChars = donorChunks.reduce((sum, c) => sum + c.content.length, 0)
      return {
        chunkCount: donorChunks.length,
        totalPages: typeof donorMeta.pageCount === 'number' ? donorMeta.pageCount : 0,
        processedPages: typeof donorMeta.processedPages === 'number' ? donorMeta.processedPages : 0,
        totalChars: typeof donorMeta.charCount === 'number' ? donorMeta.charCount : fallbackChars,
        hasPageInfo: typeof donorMeta.hasPageInfo === 'boolean' ? donorMeta.hasPageInfo : false,
        wasTruncated: donorTruncated,
        embeddingDimension: resolvedDim,
        reusedFromDocumentId: donor.id,
      }
    }

    return null
  }

  private resolveChunkingConfig(document: Document): {
    chunkSize: number
    chunkOverlap: number
    separators?: string[]
  } {
    const smartConfig = getSmartChunkingConfig(document.mimeType, document.originalName)
    const useSmartDefaults = this.config.chunkSize === 1500 && this.config.chunkOverlap === 100

    return {
      chunkSize: useSmartDefaults ? smartConfig.chunkSize : this.config.chunkSize,
      chunkOverlap: useSmartDefaults ? smartConfig.chunkOverlap : this.config.chunkOverlap,
      separators: useSmartDefaults ? smartConfig.separators : undefined,
    }
  }

  private safeParseMetadata(raw: string | null | undefined): Record<string, unknown> {
    if (!raw) return {}
    try {
      return JSON.parse(raw)
    } catch {
      return {}
    }
  }

  private async getMaxPageNumber(documentId: number): Promise<number> {
    const result = await this.prisma.documentChunk.aggregate({
      where: {
        documentId,
        pageNumber: { not: null },
      },
      _max: { pageNumber: true },
    })
    return result._max?.pageNumber || 1
  }

  private async hasPageInfo(documentId: number): Promise<boolean> {
    const count = await this.prisma.documentChunk.count({
      where: {
        documentId,
        pageNumber: { not: null },
      },
    })
    return count > 0
  }

  private inferDocumentType(
    filename: string,
    mimeType: string
  ): 'code' | 'table' | 'report' | 'contract' | 'general' {
    const ext = filename.split('.').pop()?.toLowerCase() || ''
    if (['js', 'ts', 'py', 'java', 'css', 'html', 'json', 'jsx', 'tsx', 'md'].includes(ext)) {
      return 'code'
    }
    if (['csv'].includes(ext) || mimeType.includes('csv')) {
      return 'table'
    }
    if (filename.toLowerCase().includes('合同') || filename.toLowerCase().includes('contract')) {
      return 'contract'
    }
    if (mimeType === 'application/pdf') {
      return 'report'
    }
    return 'general'
  }

  private async buildDocumentSummary(documentId: number): Promise<string | null> {
    const chunk = await this.prisma.documentChunk.findFirst({
      where: { documentId },
      orderBy: { chunkIndex: 'asc' },
    })

    if (!chunk?.content) return null
    const trimmed = chunk.content.trim()
    if (!trimmed) return null
    return extractAnchor(trimmed, 200)
  }

  private async buildDocumentTOC(
    documentId: number
  ): Promise<DocumentOverview['toc']> {
    if (!this.sectionService) return null
    const tocTree = await this.sectionService.getDocumentTOC(documentId, 3)
    if (!tocTree || tocTree.length === 0) return null
    return this.simplifyTOC(tocTree)
  }

  private simplifyTOC(nodes: SectionTreeNode[]): DocumentTOCNode[] {
    return nodes.map((node) => ({
      title: node.title,
      path: node.path,
      level: node.level,
      startPage: node.startPage ?? null,
      endPage: node.endPage ?? null,
      children: node.children && node.children.length > 0 ? this.simplifyTOC(node.children) : undefined,
    }))
  }

  private applySampleMode(
    content: string,
    sampleMode: 'full' | 'summary' | 'headings'
  ): string {
    if (sampleMode === 'full') return content
    if (sampleMode === 'summary') {
      const firstPara = content.split('\n\n')[0] || content
      return firstPara.substring(0, 300) + (firstPara.length > 300 ? '...' : '')
    }
    if (sampleMode === 'headings') {
      const lines = content.split('\n')
      const headings = lines.filter((line) => {
        const trimmed = line.trim()
        if (!trimmed) return false
        if (trimmed.length < 60 && trimmed.length > 2) return true
        if (/^[0-9一二三四五六七八九十]+[.、)）]/.test(trimmed)) return true
        return false
      })
      return headings.slice(0, 10).join('\n') || content.substring(0, 200)
    }
    return content
  }

  private async fetchChunksByPage(
    documentId: number,
    pages: number[]
  ): Promise<Array<{ content: string; pageNumber: number | null }>> {
    if (!pages || pages.length === 0) return []
    const rows = await this.prisma.documentChunk.findMany({
      where: {
        documentId,
        pageNumber: { in: pages },
      },
      orderBy: [{ pageNumber: 'asc' }, { chunkIndex: 'asc' }],
    })
    return rows.map((row: any) => ({
      content: row.content || '',
      pageNumber: typeof row.pageNumber === 'number' ? row.pageNumber : null,
    }))
  }

  private async fetchChunksByMetadataFallback(
    documentId: number,
    options: {
      pageNumber?: number | null
      pages?: number[] | null
      range?: { start: number; end: number } | null
    }
  ): Promise<Array<{ content: string; pageNumber: number | null }>> {
    const targetPages = new Set<number>()
    if (options.pageNumber) {
      targetPages.add(options.pageNumber)
    }
    if (options.pages && options.pages.length > 0) {
      for (const page of options.pages) targetPages.add(page)
    }
    if (options.range) {
      for (let p = options.range.start; p <= options.range.end; p += 1) {
        targetPages.add(p)
      }
    }
    if (targetPages.size === 0) return []

    const chunks = await this.prisma.documentChunk.findMany({
      where: { documentId },
      orderBy: { chunkIndex: 'asc' },
    })

    const filtered = chunks
      .map((chunk: any) => {
        const meta = this.safeParseMetadata(chunk.metadata)
        const pageNumber = typeof meta.pageNumber === 'number' ? meta.pageNumber : null
        return {
          content: chunk.content || '',
          pageNumber,
        }
      })
      .filter((chunk: any) => chunk.pageNumber != null && targetPages.has(chunk.pageNumber))

    return filtered
  }

  /**
   * 获取用户的所有文档
   */
  async getUserDocuments(userId: number): Promise<Document[]> {
    return this.prisma.document.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    })
  }

  /**
   * 获取匿名用户的所有文档
   */
  async getAnonymousDocuments(anonymousKey: string): Promise<Document[]> {
    return this.prisma.document.findMany({
      where: { anonymousKey },
      orderBy: { createdAt: 'desc' },
    })
  }

  /**
   * 获取所有文档（管理员用）
   */
  async getAllDocuments(): Promise<Document[]> {
    return this.prisma.document.findMany({
      orderBy: { createdAt: 'desc' },
    })
  }
}
