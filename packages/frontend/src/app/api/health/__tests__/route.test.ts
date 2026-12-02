import { describe, expect, it } from 'vitest'
import { GET, HEAD } from '@/app/api/health/route'

describe('/api/health cache headers', () => {
  it('sets Cache-Control: no-store on GET and HEAD responses', async () => {
    const getRes = await GET()
    expect(getRes.status).toBe(200)
    expect(getRes.headers.get('cache-control')).toBe('no-store')

    const headRes = await HEAD()
    expect(headRes.status).toBe(200)
    expect(headRes.headers.get('cache-control')).toBe('no-store')
  })
})
