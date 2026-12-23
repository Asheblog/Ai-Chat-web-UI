import { withAbortSignal } from '../abort-signal'

export const DEFAULT_MAX_BODY_BYTES = 8 * 1024 * 1024

export async function readResponseBufferWithLimit(
  response: Response,
  maxBodyBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const declaredLength = Number.parseInt(response.headers.get('content-length') ?? '', 10)
  if (declaredLength > maxBodyBytes) {
    void response.body?.cancel().catch(() => undefined)
    throw new Error(`Response body is too large: ${declaredLength} bytes exceeds ${maxBodyBytes}`)
  }

  if (!response.body || typeof response.body.getReader !== 'function') {
    const buffer = Buffer.from(await withAbortSignal(() => response.arrayBuffer(), signal))
    if (buffer.length > maxBodyBytes) {
      throw new Error(`Response body is too large: ${buffer.length} bytes exceeds ${maxBodyBytes}`)
    }
    return buffer
  }

  const reader = response.body.getReader()
  const chunks: Buffer[] = []
  let total = 0
  const cancel = () => { void reader.cancel(signal?.reason).catch(() => undefined) }
  signal?.addEventListener('abort', cancel, { once: true })
  try {
    while (true) {
      const { done, value } = await withAbortSignal(() => reader.read(), signal)
      signal?.throwIfAborted()
      if (done) break
      if (!value) continue
      const chunk = Buffer.from(value)
      total += chunk.length
      if (total > maxBodyBytes) {
        await reader.cancel().catch(() => undefined)
        throw new Error(`Response body is too large: ${total} bytes exceeds ${maxBodyBytes}`)
      }
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, total)
  } finally {
    signal?.removeEventListener('abort', cancel)
    reader.releaseLock()
  }
}
