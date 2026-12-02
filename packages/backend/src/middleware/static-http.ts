import { Hono } from 'hono'
import { compress, COMPRESSIBLE_CONTENT_TYPE_REGEX } from 'hono/compress'
import { serveStatic } from '@hono/node-server/serve-static'
import path from 'node:path'

export const compressHttpResponses = compress({
  contentTypeFilter: (contentType) =>
    !/^\s*text\/event-stream(?:[;\s]|$)/i.test(contentType) &&
    COMPRESSIBLE_CONTENT_TYPE_REGEX.test(contentType),
})

const uuidFilename = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i

function resolveCacheControl(relativePath: string): string | undefined {
  const [directory] = relativePath.split(path.sep)
  if (directory === 'profiles') return 'public, max-age=604800, immutable'
  if (
    directory === 'generated' ||
    directory === 'battle' ||
    /^\d{4}\/\d{2}\/\d{2}\//.test(relativePath.split(path.sep).join('/')) ||
    uuidFilename.test(path.basename(relativePath))
  ) {
    return 'private, max-age=604800, immutable'
  }
}

export function createChatImageStaticApp(root: string, publicPath: string) {
  const app = new Hono<{ Variables: { chatImageCacheControl: string | undefined } }>()
  const serveImage = serveStatic({
    root,
    rewriteRequestPath: (requestPath) => requestPath.slice(publicPath.length),
    onFound: (servedPath, c) => {
      c.set('chatImageCacheControl', resolveCacheControl(path.relative(root, servedPath)))
    },
  })

  app.use(`${publicPath}/*`, async (c, next) => {
    const response = await serveImage(c, next)
    if (!response || (response.status !== 200 && response.status !== 206)) return response

    const cacheControl = c.get('chatImageCacheControl')
    if (cacheControl && !response.headers.has('Cache-Control')) {
      response.headers.set('Cache-Control', cacheControl)
    }

    const ifNoneMatch = c.req.header('If-None-Match')
    const ifModifiedSince = c.req.header('If-Modified-Since')
    const lastModified = response.headers.get('Last-Modified')
    const notModified = ifNoneMatch !== undefined
      ? ifNoneMatch.trim() === '*'
      : Boolean(ifModifiedSince && lastModified && Date.parse(ifModifiedSince) >= Date.parse(lastModified))
    if (response.status !== 200 || c.req.header('Range') || !notModified) return response

    await response.body?.cancel()
    const headers = new Headers(response.headers)
    headers.delete('Content-Length')
    headers.delete('Content-Type')
    return new Response(null, { status: 304, headers })
  })
  return app
}
