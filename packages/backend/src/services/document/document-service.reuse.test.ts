import os from 'os'
import path from 'path'
import fs from 'fs/promises'
import Database from 'better-sqlite3'
import { DocumentService } from './document-service'

describe('DocumentService contentHash + model vector reuse', () => {
  let tmpDir: string

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'doc-reuse-test-'))
  })

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true })
  })

  function createHarness(options: {
    donorMeta: Record<string, unknown>
    donorChunks: Array<{ chunkIndex: number; content: string; vector: number[] }>
    targetDocOverrides?: Partial<Record<string, unknown>>
    donorDocOverrides?: Partial<Record<string, unknown>>
    embeddingModel?: string
    embeddingEngine?: 'openai'
  }) {
    const caseDir = path.join(tmpDir, `case-${Math.random().toString(36).slice(2, 10)}`)
    const dbPath = path.join(caseDir, 'vectors.sqlite')
    const { mkdirSync } = require('fs') as typeof import('fs')
    mkdirSync(caseDir, { recursive: true })
    const db = new Database(dbPath)
    const donorCollection = 'doc_donor_col'
    const tableName = `vec_${donorCollection}`
    try {
      db.exec(
        `CREATE TABLE "${tableName}" (id TEXT PRIMARY KEY, text TEXT, vector BLOB, metadata TEXT)`,
      )
      const insertStmt = db.prepare(
        `INSERT INTO "${tableName}" (id, text, vector, metadata) VALUES (?, ?, ?, ?)`,
      )
      for (const chunk of options.donorChunks) {
        const f32 = new Float32Array(chunk.vector)
        const buf = Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength)
        insertStmt.run(`${10}_${chunk.chunkIndex}`, chunk.content, buf, '{}')
      }
    } finally {
      db.close()
    }

    const insertedVectors: Array<{ collection: string; items: any[] }> = []
    const createdChunks: any[] = []
    const docUpdates: any[] = []

    const targetFilePath = path.join(caseDir, 'sample.txt')
    const sampleText = 'Reusable single chunk document content for embedding vector reuse verification.'
    const donorDoc = {
      id: 10,
      userId: 1,
      anonymousKey: null,
      collectionName: donorCollection,
      chunkCount: options.donorChunks.length,
      status: 'ready',
      contentHash: 'hash-abc',
      metadata: JSON.stringify(options.donorMeta),
      ...(options.donorDocOverrides || {}),
    }

    const targetDoc = {
      id: 20,
      userId: 1,
      anonymousKey: null,
      filename: 'sample.txt',
      originalName: 'sample.txt',
      mimeType: 'text/plain',
      fileSize: sampleText.length,
      filePath: targetFilePath,
      status: 'processing',
      contentHash: 'hash-abc',
      collectionName: 'doc_target_col',
      ...(options.targetDocOverrides || {}),
    }

    const prisma = {
      document: {
        findUnique: jest.fn(async ({ where }: any) => (where.id === 20 ? targetDoc : donorDoc)),
        findMany: jest.fn(async ({ where }: any) => {
          // Enforce owner filter check
          if (where.userId !== undefined && donorDoc.userId !== where.userId) return []
          if (where.anonymousKey !== undefined && donorDoc.anonymousKey !== where.anonymousKey) return []
          if (where.contentHash && donorDoc.contentHash !== where.contentHash) return []
          if (where.id?.not === donorDoc.id) return []
          return [donorDoc]
        }),
        update: jest.fn(async ({ data }: any) => {
          docUpdates.push(data)
          return { ...targetDoc, ...data }
        }),
        updateMany: jest.fn(async ({ data }: any) => {
          docUpdates.push(data)
          return { count: 1 }
        }),
      },
      documentChunk: {
        count: jest.fn(async () => 0),
        findMany: jest.fn(async ({ where }: any) => {
          if (where.documentId === 10) {
            return options.donorChunks.map((c) => ({
              documentId: 10,
              chunkIndex: c.chunkIndex,
              content: c.content,
              tokenCount: Math.ceil(c.content.length / 4),
              pageNumber: null,
              pageStart: null,
              pageEnd: null,
              metadata: JSON.stringify({ startChar: 0, endChar: c.content.length }),
              vectorId: `10_${c.chunkIndex}`,
            }))
          }
          return createdChunks
        }),
        createMany: jest.fn(async ({ data }: any) => {
          createdChunks.push(...data)
          return { count: data.length }
        }),
      },
      documentProcessingJob: {
        findUnique: jest.fn(async () => null),
        update: jest.fn(async () => ({})),
        updateMany: jest.fn(async () => ({ count: 1 })),
      },
    }

    const vectorDB = {
      getDataPath: () => dbPath,
      insert: jest.fn(async (collection: string, items: any[]) => {
        insertedVectors.push({ collection, items })
      }),
    }

    const embedBatch = jest.fn(async (texts: string[]) => texts.map(() => [0.9, 0.8, 0.7]))
    const embeddingService = {
      getConfig: () => ({
        engine: options.embeddingEngine ?? 'openai',
        model: options.embeddingModel ?? 'text-embedding-3-small',
        batchSize: 16,
        concurrency: 1,
      }),
      getDimension: () => 1536,
      embedBatch,
    }

    const service = new DocumentService(
      prisma as any,
      vectorDB as any,
      embeddingService as any,
      {
        storageDir: tmpDir,
        chunkSize: 1000,
        chunkOverlap: 100,
        retentionDays: null,
        maxPages: 200,
      },
      { removeDocumentBridge: jest.fn(async () => undefined) },
    )

    return {
      service,
      targetFilePath,
      sampleText,
      embedBatch,
      insertedVectors,
      createdChunks,
      docUpdates,
    }
  }

  test('reuses donor chunks and sqlite Float32 vectors when contentHash, owner, embedding model, and chunking match', async () => {
    const harness = createHarness({
      donorMeta: {
        pageCount: 1,
        processedPages: 1,
        charCount: 40,
        hasPageInfo: false,
        truncated: false,
        embeddingEngine: 'openai',
        embeddingModel: 'text-embedding-3-small',
        embeddingDimension: 3,
        embeddingConfigDimension: 1536,
        chunkSize: 1000,
        chunkOverlap: 100,
      },
      donorChunks: [
        { chunkIndex: 0, content: 'chunk zero', vector: [0.1, 0.2, 0.3] },
        { chunkIndex: 1, content: 'chunk one', vector: [0.4, 0.5, 0.6] },
      ],
    })
    await fs.writeFile(harness.targetFilePath, harness.sampleText, 'utf8')

    await harness.service.processDocument(20)

    expect(harness.embedBatch).not.toHaveBeenCalled()
    expect(harness.insertedVectors).toHaveLength(1)
    expect(harness.insertedVectors[0].collection).toBe('doc_target_col')
    expect(harness.insertedVectors[0].items).toHaveLength(2)
    expect(harness.insertedVectors[0].items[0].id).toBe('20_0')
    expect(harness.insertedVectors[0].items[0].vector[0]).toBeCloseTo(0.1, 5)
    expect(harness.createdChunks).toHaveLength(2)
    expect(harness.createdChunks[1].vectorId).toBe('20_1')

    const readyUpdate = harness.docUpdates.find((u) => u.status === 'ready')
    expect(readyUpdate).toBeDefined()
    expect(JSON.parse(readyUpdate.metadata)).toMatchObject({
      embeddingModel: 'text-embedding-3-small',
      embeddingDimension: 3,
      embeddingConfigDimension: 1536,
      chunkSize: 1000,
      chunkOverlap: 100,
      reusedFromDocumentId: 10,
    })
  })

  test('skips reuse when the donor recorded a different configured embedding dimension', async () => {
    const harness = createHarness({
      donorMeta: {
        pageCount: 1,
        processedPages: 1,
        charCount: 40,
        hasPageInfo: false,
        truncated: false,
        embeddingEngine: 'openai',
        embeddingModel: 'text-embedding-3-small',
        embeddingDimension: 3,
        // 配置声明维度与应用升级/换模型映射不一致时，禁止复用旧向量
        embeddingConfigDimension: 1024,
        chunkSize: 1000,
        chunkOverlap: 100,
      },
      donorChunks: [
        { chunkIndex: 0, content: 'chunk zero', vector: [0.1, 0.2, 0.3] },
      ],
    })
    await fs.writeFile(harness.targetFilePath, harness.sampleText, 'utf8')

    await harness.service.processDocument(20)

    expect(harness.embedBatch).toHaveBeenCalledTimes(1)
    const readyUpdate = harness.docUpdates.find((u) => u.status === 'ready')
    const meta = JSON.parse(readyUpdate.metadata)
    expect(meta.embeddingConfigDimension).toBe(1536)
    expect(meta.reusedFromDocumentId).toBeUndefined()
  })

  test('falls back to regular embedding when donor used a different embedding model', async () => {
    const harness = createHarness({
      donorMeta: {
        embeddingEngine: 'openai',
        embeddingModel: 'text-embedding-3-large',
        embeddingDimension: 3,
        chunkSize: 1000,
        chunkOverlap: 100,
      },
      donorChunks: [{ chunkIndex: 0, content: 'chunk zero', vector: [0.1, 0.2, 0.3] }],
      embeddingModel: 'text-embedding-3-small',
    })
    await fs.writeFile(harness.targetFilePath, harness.sampleText, 'utf8')

    await harness.service.processDocument(20)

    expect(harness.embedBatch).toHaveBeenCalledTimes(1)
    const readyUpdate = harness.docUpdates.find((u) => u.status === 'ready')
    const meta = JSON.parse(readyUpdate.metadata)
    expect(meta.embeddingModel).toBe('text-embedding-3-small')
    expect(meta.reusedFromDocumentId).toBeUndefined()
  })

  test('does not reuse vectors owned by a different user or when donor vectors are missing', async () => {
    const crossOwner = createHarness({
      donorMeta: {
        embeddingEngine: 'openai',
        embeddingModel: 'text-embedding-3-small',
        embeddingDimension: 3,
        chunkSize: 1000,
        chunkOverlap: 100,
      },
      donorChunks: [{ chunkIndex: 0, content: 'chunk zero', vector: [0.1, 0.2, 0.3] }],
      donorDocOverrides: { userId: 999 },
    })
    await fs.writeFile(crossOwner.targetFilePath, crossOwner.sampleText, 'utf8')
    await crossOwner.service.processDocument(20)
    expect(crossOwner.embedBatch).toHaveBeenCalledTimes(1)

    // Same user & matching metadata, but missing vector rows in sqlite -> falls back cleanly
    const missingVector = createHarness({
      donorMeta: {
        embeddingEngine: 'openai',
        embeddingModel: 'text-embedding-3-small',
        embeddingDimension: 3,
        chunkSize: 1000,
        chunkOverlap: 100,
      },
      donorChunks: [{ chunkIndex: 0, content: 'chunk zero', vector: [0.1, 0.2, 0.3] }],
      donorDocOverrides: { chunkCount: 2 },
    })
    await fs.writeFile(missingVector.targetFilePath, missingVector.sampleText, 'utf8')
    await missingVector.service.processDocument(20)
    expect(missingVector.embedBatch).toHaveBeenCalledTimes(1)

    // Matching anonymousKey (with userId: null) reuses vectors cleanly
    const anonMatch = createHarness({
      donorMeta: {
        embeddingEngine: 'openai',
        embeddingModel: 'text-embedding-3-small',
        embeddingDimension: 3,
        chunkSize: 1000,
        chunkOverlap: 100,
      },
      donorChunks: [{ chunkIndex: 0, content: 'anon zero', vector: [0.25, 0.5, 0.75] }],
      donorDocOverrides: { userId: null, anonymousKey: 'anon-1' },
      targetDocOverrides: { userId: null, anonymousKey: 'anon-1' },
    })
    await fs.writeFile(anonMatch.targetFilePath, anonMatch.sampleText, 'utf8')
    await anonMatch.service.processDocument(20)
    expect(anonMatch.embedBatch).not.toHaveBeenCalled()
    expect(anonMatch.insertedVectors[0].items[0].vector[0]).toBeCloseTo(0.25, 5)
  })
})
