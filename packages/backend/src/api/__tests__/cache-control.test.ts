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
import { compressHttpResponses, createChatImageStaticApp } from '../../middleware/static-http'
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
    root.use('*', compressHttpResponses)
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
      const root = path.join(tmpRoot, 'profiles')
      const profileRel = 'profiles/2026/12/02/1-12345678-1234-1234-1234-1234567890ab.png'
      const generatedRel = 'generated/2026/12/02/1-2-0-12345678-1234-1234-1234-1234567890ab.png'
      const attachmentRel = '2026/12/02/1-2-12345678-1234-1234-1234-1234567890ab.png'
      const battleRel = 'battle/2026/12/02/1-12345678-1234-1234-1234-1234567890ab.png'
      for (const rel of [profileRel, generatedRel, attachmentRel, battleRel]) {
        const abs = path.join(root, rel)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, Buffer.from([137, 80, 78, 71]))
      }

      const app = new Hono()
      app.use('*', compressHttpResponses)
      app.route('/', createChatImageStaticApp(root, '/chat-images'))

      const profRes = await app.request(`http://localhost/chat-images/${profileRel}`)
      expect(profRes.status).toBe(200)
      expect(profRes.headers.get('Cache-Control')).toBe('public, max-age=604800, immutable')
      await profRes.arrayBuffer()

      const genRes = await app.request(`http://localhost/chat-images/${generatedRel}`)
      expect(genRes.status).toBe(200)
      expect(genRes.headers.get('Cache-Control')).toBe('private, max-age=604800, immutable')
      const lastModified = genRes.headers.get('Last-Modified')
      expect(lastModified).toBeTruthy()
      await genRes.arrayBuffer()

      const attRes = await app.request(`http://localhost/chat-images/${attachmentRel}`)
      expect(attRes.status).toBe(200)
      expect(attRes.headers.get('Cache-Control')).toBe('private, max-age=604800, immutable')
      await attRes.arrayBuffer()

      const battleRes = await app.request(`http://localhost/chat-images/${battleRel}`)
      expect(battleRes.status).toBe(200)
      expect(battleRes.headers.get('Cache-Control')).toBe('private, max-age=604800, immutable')
      await battleRes.arrayBuffer()

      const notModified = await app.request(`http://localhost/chat-images/${generatedRel}`, {
        headers: { 'If-Modified-Since': lastModified! },
      })
      expect(notModified.status).toBe(304)
      expect(notModified.headers.get('Cache-Control')).toBe('private, max-age=604800, immutable')
      expect(notModified.headers.get('Content-Length')).toBeNull()
      expect(notModified.body).toBeNull()

      const changed = await app.request(`http://localhost/chat-images/${generatedRel}`, {
        headers: { 'If-Modified-Since': lastModified!, 'If-None-Match': '"another-version"' },
      })
      expect(changed.status).toBe(200)
      expect((await changed.arrayBuffer()).byteLength).toBe(4)
      const head = await app.request(`http://localhost/chat-images/${generatedRel}`, { method: 'HEAD' })
      expect(head.headers.get('Last-Modified')).toBe(lastModified)
      expect(head.headers.get('Cache-Control')).toBe('private, max-age=604800, immutable')
      const ranged = await app.request(`http://localhost/chat-images/${generatedRel}`, {
        headers: { Range: 'bytes=0-1' },
      })
      expect(ranged.status).toBe(206)
      expect(ranged.headers.get('Cache-Control')).toBe('private, max-age=604800, immutable')
      expect(ranged.headers.get('Content-Range')).toBe('bytes 0-1/4')
      expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(Uint8Array.of(137, 80))

      const missing = await app.request('http://localhost/chat-images/generated/missing-uuid.png')
      expect(missing.status).toBe(404)
      expect(missing.headers.get('Cache-Control')).toBeNull()
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true })
    }
  })
})
