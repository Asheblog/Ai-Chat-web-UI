import { Hono } from 'hono'
import { z } from 'zod'
import { zValidator } from '@hono/zod-validator'
import { actorMiddleware, requireUserActor, adminOnlyMiddleware } from '../middleware/auth'
import type { ApiResponse } from '../types'
import { THINKING_DIALECTS } from '@aichat/shared'
import { SUPPORTED_AUTH_TYPES, SUPPORTED_PROVIDERS, type AuthType } from '../utils/providers'
import {
  ConnectionServiceError,
  type ConnectionService,
} from '../services/connections'
import {
  invalidateCompletionLimitCache as defaultInvalidateCompletionLimitCache,
  invalidateContextWindowCache as defaultInvalidateContextWindowCache,
} from '../services/context/legacy-utils'

const capabilitySchema = z.object({
  vision: z.boolean().optional(),
  image_generation: z.boolean().optional(),
})

const thinkingDialectEnum = z.enum(THINKING_DIALECTS)

const authTypeEnum = z.enum(SUPPORTED_AUTH_TYPES as unknown as [AuthType, ...AuthType[]])

/**
 * 旧导出包可能带已移除的 `session`：原样透传给服务层，落库为“待重新配置”的旧行。
 * 不能在这里归一成 bearer，否则会丢掉待配置标记并把旧 Key 当 bearer Key 静默使用。
 */
const importAuthTypeEnum = z.union([authTypeEnum, z.literal('session')])

const apiKeySchema = z.object({
  id: z.number().int().positive().optional(),
  apiKeyLabel: z.string().optional(),
  apiKey: z.string().optional(),
  modelIds: z.array(z.string()).optional(),
  enable: z.boolean().optional().default(true),
})

const connectionSchema = z.object({
  displayName: z.string().trim().min(1),
  provider: z.enum(SUPPORTED_PROVIDERS),
  thinkingDialect: thinkingDialectEnum.optional(),
  baseUrl: z.string().url(),
  authType: authTypeEnum.optional().default('bearer'),
  headers: z.record(z.string(), z.string()).optional(),
  prefixId: z.string().optional(),
  tags: z.array(z.object({ name: z.string() })).optional(),
  defaultCapabilities: capabilitySchema.partial().optional(),
  apiKeys: z.array(apiKeySchema).min(1),
})

const importApiKeySchema = z.object({
  apiKeyLabel: z.string().nullish(),
  apiKey: z.string().optional(),
  modelIds: z.array(z.string()).optional(),
  enable: z.boolean().optional().default(true),
})

const importConnectionSchema = connectionSchema
  .omit({ displayName: true })
  .extend({
    displayName: z.string().trim().min(1).optional(),
    authType: importAuthTypeEnum.optional().default('bearer'),
    apiKeys: z.array(importApiKeySchema).min(1),
    /** Legacy export packages only; mapped to thinkingDialect then discarded. */
    vendor: z.string().nullish(),
  })

const importPayloadSchema = z.object({
  schemaVersion: z.union([z.literal(1), z.literal(2)]),
  exportedAt: z.string().optional(),
  connections: z.array(importConnectionSchema),
  skippedKeys: z.number().optional(),
  skippedReasons: z.array(z.string()).optional(),
})

const handleServiceError = (
  c: any,
  error: unknown,
  fallbackMessage: string,
  logLabel: string,
) => {
  if (error instanceof ConnectionServiceError) {
    return c.json({ success: false, error: error.message }, error.statusCode)
  }
  console.error(logLabel, error)
  return c.json({ success: false, error: fallbackMessage }, 500)
}

export interface ConnectionsApiDeps {
  connectionService: ConnectionService
  invalidateContextWindowCache?: () => void
  invalidateCompletionLimitCache?: () => void
}

export const createConnectionsApi = (deps: ConnectionsApiDeps) => {
  const service = deps.connectionService
  const invalidateContextWindowCache =
    deps.invalidateContextWindowCache ?? (() => defaultInvalidateContextWindowCache())
  const invalidateCompletionLimitCache =
    deps.invalidateCompletionLimitCache ?? (() => defaultInvalidateCompletionLimitCache())
  const router = new Hono()

  router.use('*', actorMiddleware)
  router.use('/export', async (c, next) => {
    c.header('Cache-Control', 'private, no-store')
    await next()
    if (!c.res.headers.has('Cache-Control')) {
      c.header('Cache-Control', 'private, no-store')
    }
  })

  router.get('/', requireUserActor, adminOnlyMiddleware, async (c) => {
    try {
      const rows = await service.listSystemConnections()
      return c.json<ApiResponse>({ success: true, data: rows })
    } catch (error) {
      return handleServiceError(c, error, 'Failed to list connections', 'List connections error:')
    }
  })

  router.post(
    '/',
    requireUserActor,
    adminOnlyMiddleware,
    zValidator('json', connectionSchema),
    async (c) => {
      try {
        const payload = c.req.valid('json')
        const row = await service.createSystemConnection(payload)
        return c.json<ApiResponse>({ success: true, data: row, message: 'Connection created' })
      } catch (error) {
        return handleServiceError(c, error, 'Failed to create connection', 'Create connection error:')
      }
    },
  )

  router.get('/export', requireUserActor, adminOnlyMiddleware, async (c) => {
    try {
      const actor = c.get('actor')
      const userId = actor?.type === 'user' ? actor.id : null
      const data = await service.exportSystemConnections({ userId })
      return c.json<ApiResponse>({ success: true, data })
    } catch (error) {
      return handleServiceError(c, error, 'Failed to export connections', 'Export connections error:')
    }
  })

  router.post(
    '/import',
    requireUserActor,
    adminOnlyMiddleware,
    zValidator('json', importPayloadSchema),
    async (c) => {
      try {
        const payload = c.req.valid('json')
        const actor = c.get('actor')
        const userId = actor?.type === 'user' ? actor.id : null
        const data = await service.importSystemConnections(payload, { userId })
        invalidateContextWindowCache()
        invalidateCompletionLimitCache()
        return c.json<ApiResponse>({ success: true, data, message: 'Connections imported' })
      } catch (error) {
        return handleServiceError(c, error, 'Failed to import connections', 'Import connections error:')
      }
    },
  )

  router.put(
    '/:id',
    requireUserActor,
    adminOnlyMiddleware,
    zValidator('json', connectionSchema),
    async (c) => {
      try {
        const id = parseInt(c.req.param('id')!, 10)
        if (Number.isNaN(id)) {
          return c.json<ApiResponse>({ success: false, error: 'Invalid connection id' }, 400)
        }
        const payload = c.req.valid('json')
        const row = await service.updateSystemConnection(id, payload)
        invalidateContextWindowCache()
        invalidateCompletionLimitCache()
        return c.json<ApiResponse>({ success: true, data: row, message: 'Connection updated' })
      } catch (error) {
        return handleServiceError(c, error, 'Failed to update connection', 'Update connection error:')
      }
    },
  )

  router.delete('/:id', requireUserActor, adminOnlyMiddleware, async (c) => {
    try {
      const id = parseInt(c.req.param('id')!, 10)
      if (Number.isNaN(id)) {
        return c.json<ApiResponse>({ success: false, error: 'Invalid connection id' }, 400)
      }
      await service.deleteSystemConnection(id)
      invalidateContextWindowCache()
      invalidateCompletionLimitCache()
      return c.json<ApiResponse>({ success: true, message: 'Connection deleted' })
    } catch (error) {
      return handleServiceError(c, error, 'Failed to delete connection', 'Delete connection error:')
    }
  })

  router.post('/verify', requireUserActor, zValidator('json', connectionSchema), async (c) => {
    try {
      const payload = c.req.valid('json')
      const result = await service.verifyConnectionConfig(payload)
      return c.json<ApiResponse>({
        success: true,
        message: 'Connection verified',
        data: result,
      })
    } catch (error) {
      return handleServiceError(c, error, 'Verify failed', 'Verify connection error:')
    }
  })

  return router
}
