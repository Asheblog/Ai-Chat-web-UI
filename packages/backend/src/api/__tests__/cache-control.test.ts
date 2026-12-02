jest.mock('../../middleware/auth', () => ({
  actorMiddleware: async (c: any, next: any) => {
    c.set('actor', {
      type: 'user',
      id: 1,
      role: 'ADMIN',
      status: 'ACTIVE',
      username: 'tester',
      identifier: 'user:1',
    })
    c.set('user', {
      id: 1,
      username: 'tester',
      role: 'ADMIN',
      status: 'ACTIVE',
    })
    await next()
  },
  requireUserActor: async (_c: any, next: any) => next(),
  adminOnlyMiddleware: async (_c: any, next: any) => next(),
}))

jest.mock('../../services/python-runtime', () => ({
  PythonRuntimeServiceError: class extends Error {},
}))

jest.mock('../../services/settings/settings-facade', () => ({
  SettingsServiceError: class extends Error {},
  HealthServiceError: class extends Error {},
}))

jest.mock('../../utils/providers', () => ({
  SUPPORTED_AUTH_TYPES: ['bearer', 'none', 'system_oauth'],
  SUPPORTED_PROVIDERS: ['openai', 'openai_responses', 'anthropic', 'google_genai'],
  buildHeaders: jest.fn(async () => ({})),
  convertOpenAIReasoningPayload: (payload: any) => payload,
  supportsSseStreaming: () => true,
}))

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Hono } from 'hono'
import { compress, COMPRESSIBLE_CONTENT_TYPE_REGEX } from 'hono/compress'
import { serveStatic } from '@hono/node-server/serve-static'
import { createAuthApi } from '../auth'
import { createConnectionsApi } from '../connections'
import { createSecretVaultApi } from '../secret-vault'
import { createSettingsApi } from '../settings'
import { createOpenAICompatApi } from '../openai-compatible'
import type { AppConfig } from '../../config/app-config'

const testConfig = {
  server: {
    port: 3001,
    host: '0.0.0.0',
    displayHost: 'localhost',
    corsEnabled: true,
    corsOrigin: '*',
    cookieSecure: false,
  },
  storage: {
    root: '/tmp',
    publicPath: '/chat-images',
    defaultRetentionDays: 30,
    baseUrl: '',
  },
  chat: { messageDedupeWindowMs: 1000 },
  retry: { upstream429Ms: 1000, upstream5xxMs: 2000 },
  modelCatalog: { ttlSeconds: 600, refreshIntervalMs: 600000 },
} as AppConfig

describe('sensitive API Cache-Control, SSE headers, and connection delete cache invalidation', () => {
  it('sets Cache-Control: private, no-store on /api/auth/*, /api/secrets/*, /api/connections/export, and /api/settings/system', async () => {
    const authApp = createAuthApi({
      authService: {
        listSessions: jest.fn(async () => []),
      } as any,
      config: testConfig,
    })
    const authRes = await authApp.request('http://localhost/me')
    expect(authRes.status).toBe(200)
    expect(authRes.headers.get('Cache-Control')).toBe('private, no-store')

    const secretsApp = createSecretVaultApi({
      listSecretsByKind: jest.fn(async () => []),
    } as any)
    const secretRes = await secretsApp.request('http://localhost/')
    expect(secretRes.status).toBe(200)
    expect(secretRes.headers.get('Cache-Control')).toBe('private, no-store')

    const connectionsApp = createConnectionsApi({
      connectionService: {
        exportSystemConnections: jest.fn(async () => ({ schemaVersion: 2, connections: [] })),
        listSystemConnections: jest.fn(async () => []),
      } as any,
      invalidateContextWindowCache: jest.fn(),
      invalidateCompletionLimitCache: jest.fn(),
    })
    const exportRes = await connectionsApp.request('http://localhost/export')
    expect(exportRes.status).toBe(200)
    expect(exportRes.headers.get('Cache-Control')).toBe('private, no-store')

    const listConnRes = await connectionsApp.request('http://localhost/')
    expect(listConnRes.status).toBe(200)
    expect(listConnRes.headers.get('Cache-Control')).toBeNull()

    const settingsApp = createSettingsApi({
      settingsFacade: {
        getSystemSettings: jest.fn(async () => ({})),
        getPublicBranding: jest.fn(async () => ({ brand_text: 'AI' })),
      } as any,
      pythonRuntimeService: {} as any,
    })
    const sysRes = await settingsApp.request('http://localhost/system')
    expect(sysRes.status).toBe(200)
    expect(sysRes.headers.get('Cache-Control')).toBe('private, no-store')

    const brandingRes = await settingsApp.request('http://localhost/branding')
    expect(brandingRes.status).toBe(200)
    expect(brandingRes.headers.get('Cache-Control')).toBeNull()
  })

  it('invalidates context and completion caches on DELETE /connections/:id', async () => {
    const deleteSystemConnection = jest.fn(async () => undefined)
    const invalidateContextWindowCache = jest.fn()
    const invalidateCompletionLimitCache = jest.fn()
    const app = createConnectionsApi({
      connectionService: { deleteSystemConnection } as any,
      invalidateContextWindowCache,
      invalidateCompletionLimitCache,
    })

    const res = await app.request('http://localhost/5', { method: 'DELETE' })
    expect(res.status).toBe(200)
    expect(deleteSystemConnection).toHaveBeenCalledWith(5)
    expect(invalidateContextWindowCache).toHaveBeenCalledTimes(1)
    expect(invalidateCompletionLimitCache).toHaveBeenCalledTimes(1)
  })

  it('includes X-Accel-Buffering: no on /v1 SSE responses and excludes text/event-stream from compress filter', async () => {
    const resolver = {
      resolveModelIdForUser: jest.fn(),
      resolveModelForRequest: jest.fn(async () => ({
        rawModelId: 'gpt-4o',
        connection: {
          provider: 'openai',
          baseUrl: 'https://api.example.com/v1',
          authType: 'none',
          apiKey: '',
          headersJson: '',
        },
      })),
    } as any

    const sseBody = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`data: ${'x'.repeat(2048)}\n\n`))
        controller.close()
      },
    })
    const fetchImpl = jest.fn(async () => {
      return new Response(sseBody, {
        status: 200,
        headers: { 'Content-Type': 'text/event-stream; charset=utf-8' },
      })
    })

    const root = new Hono()
    root.use(
      '*',
      compress({
        contentTypeFilter: (contentType) =>
          Boolean(contentType) &&
          !/^\s*text\/event-stream(?:[;\s]|$)/i.test(contentType) &&
          COMPRESSIBLE_CONTENT_TYPE_REGEX.test(contentType),
      }),
    )
    root.get('/large-json', (c) => c.json({ data: 'a'.repeat(2048) }))
    root.route('/v1', createOpenAICompatApi({ modelResolverService: resolver, fetchImpl }))

    const sseRes = await root.request('http://localhost/v1/chat/completions', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'accept-encoding': 'gzip',
      },
      body: JSON.stringify({
        model: 'gpt-4o',
        stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })
    expect(sseRes.status).toBe(200)
    expect(sseRes.headers.get('X-Accel-Buffering')).toBe('no')
    expect(sseRes.headers.get('Content-Encoding')).toBeNull()

    const jsonRes = await root.request('http://localhost/large-json', {
      headers: { 'accept-encoding': 'gzip' },
    })
    expect(jsonRes.status).toBe(200)
    expect(jsonRes.headers.get('Content-Encoding')).toBe('gzip')
  })

  it('serves profiles as public immutable, UUID chat/generated/battle images as private immutable, and negotiates 304 on If-Modified-Since', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'aichat-static-cache-'))
    try {
      const profileRel = 'profiles/2026/12/02/1-12345678-1234-1234-1234-1234567890ab.png'
      const generatedRel = 'generated/2026/12/02/1-2-0-12345678-1234-1234-1234-1234567890ab.png'
      const attachmentRel = '2026/12/02/1-2-12345678-1234-1234-1234-1234567890ab.png'
      for (const rel of [profileRel, generatedRel, attachmentRel]) {
        const abs = path.join(tmpRoot, rel)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, Buffer.from([137, 80, 78, 71]))
      }

      const uuidRegex = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i
      const resolveCacheControl = (servedPath: string): string | null => {
        const normalized = servedPath.replace(/\\/g, '/')
        if (/(^|\/)profiles\//.test(normalized)) {
          return 'public, max-age=604800, immutable'
        }
        if (
          /(^|\/)(?:generated|battle)\//.test(normalized) ||
          /\b\d{4}\/\d{2}\/\d{2}\//.test(normalized) ||
          uuidRegex.test(normalized)
        ) {
          return 'private, max-age=604800, immutable'
        }
        return null
      }

      const app = new Hono()
      const rootResolved = path.resolve(tmpRoot)
      const ctxKey = '__chatImageCacheControl'
      app.use('/chat-images/*', async (c, next) => {
        if (c.req.method !== 'GET' && c.req.method !== 'HEAD') return next()
        const ims = !c.req.header('range') ? c.req.header('if-modified-since') : undefined
        if (ims) {
          const imsMs = Date.parse(ims)
          if (Number.isFinite(imsMs)) {
            const rel = c.req.path.replace(/^\/chat-images\//, '')
            const target = path.resolve(rootResolved, rel)
            const stats = fs.statSync(target)
            const mtimeSecMs = Math.floor(stats.mtimeMs / 1000) * 1000
            if (imsMs >= mtimeSecMs) {
              c.header('Last-Modified', stats.mtime.toUTCString())
              const cc = resolveCacheControl(target)
              if (cc) c.header('Cache-Control', cc)
              return c.body(null, 304)
            }
          }
        }
        await next()
        const cc = c.get(ctxKey as any) as string | undefined
        if (cc && (c.res.status === 200 || c.res.status === 206) && !c.res.headers.has('Cache-Control')) {
          c.header('Cache-Control', cc)
        }
      })
      app.use(
        '/chat-images/*',
        serveStatic({
          root: tmpRoot,
          rewriteRequestPath: (p) => p.replace(/^\/chat-images/, ''),
          onFound: (servedPath, c) => {
            const cc = resolveCacheControl(servedPath)
            if (cc) c.set(ctxKey as any, cc)
          },
        }),
      )

      const profRes = await app.request(`http://localhost/chat-images/${profileRel}`)
      expect(profRes.status).toBe(200)
      expect(profRes.headers.get('Cache-Control')).toBe('public, max-age=604800, immutable')

      const genRes = await app.request(`http://localhost/chat-images/${generatedRel}`)
      expect(genRes.status).toBe(200)
      expect(genRes.headers.get('Cache-Control')).toBe('private, max-age=604800, immutable')
      const lastModified = genRes.headers.get('Last-Modified')
      expect(lastModified).toBeTruthy()

      const attRes = await app.request(`http://localhost/chat-images/${attachmentRel}`)
      expect(attRes.status).toBe(200)
      expect(attRes.headers.get('Cache-Control')).toBe('private, max-age=604800, immutable')

      const notModified = await app.request(`http://localhost/chat-images/${generatedRel}`, {
        headers: { 'If-Modified-Since': lastModified! },
      })
      expect(notModified.status).toBe(304)
      expect(notModified.headers.get('Cache-Control')).toBe('private, max-age=604800, immutable')

      const missing = await app.request('http://localhost/chat-images/generated/missing-uuid.png')
      expect(missing.status).toBe(404)
      expect(missing.headers.get('Cache-Control')).toBeNull()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
