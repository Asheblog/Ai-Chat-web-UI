import assert from 'node:assert/strict'
import test from 'node:test'
import { buildUnifiedReleaseNotes } from '../../../scripts/extract-release-notes.mjs'
import {
  checkLatestClientUpdate,
  isTrustedReleaseUrl,
  selectPlatformReleaseAsset,
} from '../dist/client-update.js'

const releases = 'https://github.com/Asheblog/Ai-Chat-web-UI/releases'
const download = (name) => `${releases}/download/v2.4.0/${name}`
const asset = (name, url = download(name)) => ({ name, browser_download_url: url, size: 1024 })
const win = 'aichat-desktop-2.4.0-win-x64.exe'
const apk = 'aichat-mobile-2.4.0-android.apk'

function check(fetchFn, options = {}) {
  return checkLatestClientUpdate({ currentVersion: '2.3.0', platform: 'windows', fetchFn, ...options })
}

test('update URLs are limited to this project’s release pages and downloads', () => {
  for (const url of [releases, `${releases}/latest`, `${releases}/tag/v2.4.0`, download(apk)]) {
    assert.equal(isTrustedReleaseUrl(url), true, url)
  }
  for (const url of [
    'https://github.com/example/unrelated/releases/tag/v2.4.0',
    `${releases}-notes/tag/v2.4.0`,
    `${releases}/tag/v2.4.0/extra`,
    `${releases}/download/v2.4.0/..`,
  ]) {
    assert.equal(isTrustedReleaseUrl(url), false, url)
  }
})

test('only the verified publishing contract supplies platform installers and matching checksums', () => {
  const x86 = 'aichat-desktop-2.4.0-win-ia32.exe'
  const otherApk = 'separate-product.apk'
  const windows = { version: '2.4.0', platform: 'windows', arch: 'x64' }
  const android = { version: '2.4.0', platform: 'android' }
  assert.equal(selectPlatformReleaseAsset([asset(x86)], windows), null)
  assert.equal(selectPlatformReleaseAsset([asset(otherApk)], android), null)
  assert.equal(selectPlatformReleaseAsset([asset(win, download(apk))], windows), null)
  assert.deepEqual(selectPlatformReleaseAsset([asset(win), asset(`${win}.sha256`, download(apk))], windows), {
    asset: { name: win, url: download(win), size: 1024 },
    checksumUrl: null,
  })
  assert.equal(selectPlatformReleaseAsset([asset(apk), asset(`${apk}.sha256`)], android)?.checksumUrl, download(`${apk}.sha256`))
})

test('uses the matching tag page even if GitHub metadata points to another release', async () => {
  const result = await check(async () => Response.json({
    tag_name: 'v2.4.0', html_url: `${releases}/tag/v2.3.0`, assets: [asset(win)],
  }))
  assert.equal(result.status, 'update-available')
  assert.equal(result.update.releaseUrl, `${releases}/tag/v2.4.0`)
  assert.equal(result.update.downloadUrl, download(win))
})

test('shows the generated release highlights without the installer section', async () => {
  const highlights = '- 修复客户端更新检查'
  const body = buildUnifiedReleaseNotes({ tag: 'v2.4.0', body: highlights })
  const result = await check(async () => Response.json({ tag_name: 'v2.4.0', body, assets: [asset(win)] }))

  assert.equal(result.status, 'update-available')
  assert.equal(result.update.releaseNotes, highlights)
})

test('a forbidden response without a rate-limit indication retains its HTTP error', async () => {
  const result = await check(async () => new Response(null, { status: 403 }))
  assert.equal(result.status, 'error')
  assert.equal(result.code, 'network')
  assert.match(result.message, /403/)
})

test('the update timeout includes reading the response body', async () => {
  const result = await check(async (_url, { signal }) => {
    const stream = new ReadableStream({
      start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true })
      },
    })
    return new Response(stream)
  }, { timeoutMs: 1 })
  assert.equal(result.status, 'error')
  assert.equal(result.code, 'network')
  assert.match(result.message, /超时/)
})
