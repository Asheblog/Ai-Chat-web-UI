jest.mock('../../middleware/auth', () => ({
  actorMiddleware: async (c: any, next: any) => { c.set('actor', { type: 'user', id: 1, role: c.req.header('x-role') || 'ADMIN', identifier: 'user:1' }); await next() },
  requireUserActor: async (_c: any, next: any) => next(),
  adminOnlyMiddleware: async (c: any, next: any) => c.get('actor').role === 'ADMIN' ? next() : c.json({ success: false }, 403),
}))
jest.mock('../../services/python-runtime', () => ({ PythonRuntimeServiceError: class extends Error {} }))
jest.mock('../../services/settings/settings-facade', () => ({ SettingsServiceError: class extends Error {}, HealthServiceError: class extends Error {} }))

import { createSettingsApi } from '../settings'

describe('DeepSeek system settings HTTP boundary', () => {
  const setup = () => {
    const updateSystemSettings = jest.fn(async () => undefined)
    const app = createSettingsApi({ settingsFacade: { updateSystemSettings } as any, pythonRuntimeService: {} as any })
    return { app, updateSystemSettings }
  }

  test.each(['new-search-key', ''])('forwards explicit key %p, Fetch and fifth engine configuration', async key => {
    const { app, updateSystemSettings } = setup()
    const payload = { web_search_api_key_deepseek: key, web_search_deepseek_fetch_enable: true, web_search_enabled_engines: ['tavily', 'brave', 'metaso', 'exa', 'deepseek'], web_search_parallel_max_engines: 5 }
    const response = await app.request('/system', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    expect(response.status).toBe(200)
    expect(updateSystemSettings).toHaveBeenCalledWith(payload)
  })

  test('accepts the scholar search scope offered by settings', async () => {
    const { app, updateSystemSettings } = setup()
    const payload = { web_search_scope: 'scholar' }
    const response = await app.request('/system', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    expect(response.status).toBe(200)
    expect(updateSystemSettings).toHaveBeenCalledWith(payload)
  })

  test('accepts automatic output limits and forwards installation policy and reading deadline', async () => {
    const { app, updateSystemSettings } = setup()
    const payload = { reasoning_max_output_tokens_default: 0, extension_install_tool_enable: false, web_search_auto_read_batch_timeout_ms: 25000 }
    const response = await app.request('/system', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    expect(response.status).toBe(200)
    expect(updateSystemSettings).toHaveBeenCalledWith(payload)
  })

  test('does not synthesize an omitted key or accept an internal vault reference', async () => {
    const { app, updateSystemSettings } = setup()
    const response = await app.request('/system', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ web_search_deepseek_fetch_enable: false, web_search_deepseek_secret_id: '99' }) })
    expect(response.status).toBe(200)
    expect(updateSystemSettings).toHaveBeenCalledWith({ web_search_deepseek_fetch_enable: false })
  })

  test('rejects writes by non-admin users', async () => {
    const { app, updateSystemSettings } = setup()
    const response = await app.request('/system', { method: 'PUT', headers: { 'content-type': 'application/json', 'x-role': 'USER' }, body: JSON.stringify({ web_search_api_key_deepseek: 'key' }) })
    expect(response.status).toBe(403)
    expect(updateSystemSettings).not.toHaveBeenCalled()
  })
})

describe('URL reader system settings HTTP boundary', () => {
  const setup = () => {
    const updateSystemSettings = jest.fn(async () => undefined)
    const app = createSettingsApi({ settingsFacade: { updateSystemSettings } as any, pythonRuntimeService: {} as any })
    return { app, updateSystemSettings }
  }

  test.each(['new-reader-key', ''])('forwards explicit URL reader key %p and opt-in switches', async key => {
    const { app, updateSystemSettings } = setup()
    const payload = {
      url_reader_youtube_api_key: key,
      url_reader_supadata_api_key: key,
      url_reader_jina_api_key: key,
      url_reader_supadata_allow_auto: true,
      url_reader_jina_fallback_enable: true,
    }
    const response = await app.request('/system', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload) })
    expect(response.status).toBe(200)
    expect(updateSystemSettings).toHaveBeenCalledWith(payload)
  })

  test('does not synthesize omitted reader keys or accept internal vault references', async () => {
    const { app, updateSystemSettings } = setup()
    const response = await app.request('/system', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ url_reader_jina_fallback_enable: false, url_reader_jina_secret_id: '99' }),
    })
    expect(response.status).toBe(200)
    expect(updateSystemSettings).toHaveBeenCalledWith({ url_reader_jina_fallback_enable: false })
  })
})
