export const DEFAULT_UPDATE_REPO = 'Asheblog/Ai-Chat-web-UI'
export const DEFAULT_RELEASES_API_URL =
  'https://api.github.com/repos/Asheblog/Ai-Chat-web-UI/releases/latest'
export const DEFAULT_RELEASES_PAGE_URL =
  'https://github.com/Asheblog/Ai-Chat-web-UI/releases/latest'
export const AUTO_UPDATE_CHECK_COOLDOWN_MS = 12 * 60 * 60 * 1000
export const UPDATE_CHECK_TIMEOUT_MS = 10_000

export type ClientUpdatePlatform = 'windows' | 'macos' | 'android' | 'ios'

export type ClientUpdateInfo = {
  currentVersion: string
  latestVersion: string
  tagName: string
  releaseName: string
  publishedAt: string | null
  releaseNotes: string
  releaseUrl: string
  downloadUrl: string | null
  assetName: string | null
  assetSize: number | null
  checksumUrl: string | null
}

export type ClientUpdateErrorCode = 'network' | 'rate-limit' | 'invalid-response' | 'not-found'

export type ClientUpdateCheckResult =
  | {
      status: 'update-available'
      checkedAt: string
      currentVersion: string
      update: ClientUpdateInfo
    }
  | {
      status: 'up-to-date'
      checkedAt: string
      currentVersion: string
      latestVersion: string
      releaseUrl: string
    }
  | {
      status: 'error'
      checkedAt: string
      currentVersion: string
      code: ClientUpdateErrorCode
      message: string
      releaseUrl: string
    }

export type ClientUpdatePersistedState = {
  lastCheckedAt: string | null
  skippedVersion: string | null
}

export type ClientReleaseAsset = {
  name?: unknown
  browser_download_url?: unknown
  size?: unknown
}

const STRICT_SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/i
const LOOSE_SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:$|[^0-9])/i
const TRUSTED_RELEASE_HOSTS = new Set([
  'github.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
])

export function parseStrictSemver(raw: string): [number, number, number] | null {
  if (typeof raw !== 'string') return null
  const match = STRICT_SEMVER_RE.exec(raw.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function parseLooseSemver(raw: string): [number, number, number] | null {
  if (typeof raw !== 'string') return null
  const match = LOOSE_SEMVER_RE.exec(raw.trim())
  if (!match) return null
  return [Number(match[1]), Number(match[2]), Number(match[3])]
}

export function compareSemver(
  a: readonly [number, number, number],
  b: readonly [number, number, number],
): -1 | 0 | 1 {
  for (let i = 0; i < 3; i += 1) {
    if (a[i]! > b[i]!) return 1
    if (a[i]! < b[i]!) return -1
  }
  return 0
}

export function isNewerSemver(latestRaw: string, currentRaw: string): boolean {
  const latest = parseStrictSemver(latestRaw)
  const current = parseLooseSemver(currentRaw)
  if (!latest || !current) return false
  return compareSemver(latest, current) > 0
}

export function isTrustedReleaseUrl(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false
  const trimmed = raw.trim()
  if (!trimmed || /[\x00-\x1f\x7f\\]/.test(trimmed)) return false
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol !== 'https:') return false
    if (parsed.username || parsed.password) return false
    return TRUSTED_RELEASE_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

function pickValidAsset(rawAssets: unknown): ClientReleaseAsset[] {
  if (!Array.isArray(rawAssets)) return []
  return rawAssets.filter((item): item is ClientReleaseAsset => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return false
    const asset = item as ClientReleaseAsset
    return (
      typeof asset.name === 'string' &&
      asset.name.trim().length > 0 &&
      isTrustedReleaseUrl(asset.browser_download_url)
    )
  })
}

export function selectPlatformReleaseAsset(
  rawAssets: unknown,
  options: { version: string; platform: ClientUpdatePlatform; arch?: string },
): { asset: { name: string; url: string; size: number | null }; checksumUrl: string | null } | null {
  const assets = pickValidAsset(rawAssets)
  const version = options.version.trim().replace(/^v/i, '')
  const arch = (options.arch ?? (options.platform === 'macos' || options.platform === 'ios' ? 'arm64' : 'x64')).toLowerCase()

  const normalized = assets.map((asset) => {
    const name = String(asset.name).trim()
    const url = String(asset.browser_download_url).trim()
    const size =
      typeof asset.size === 'number' && Number.isFinite(asset.size) && asset.size >= 0
        ? Math.floor(asset.size)
        : null
    return { name, lower: name.toLowerCase(), url, size }
  })

  let preferredNames: string[] = []
  let matchFallback: (candidate: { lower: string }) => boolean

  switch (options.platform) {
    case 'windows':
      preferredNames = [
        `aichat-desktop-${version}-win-${arch}.exe`.toLowerCase(),
        `aichat-desktop-${version}-win-x64.exe`.toLowerCase(),
      ]
      matchFallback = (c) =>
        c.lower.endsWith('.exe') && !c.lower.endsWith('.sha256') && c.lower.includes('win')
      break
    case 'android':
      preferredNames = [`aichat-mobile-${version}-android.apk`.toLowerCase()]
      matchFallback = (c) => c.lower.endsWith('.apk') && !c.lower.endsWith('.sha256')
      break
    case 'macos':
      preferredNames = [
        `aichat-desktop-${version}-mac-${arch}.dmg`.toLowerCase(),
        `aichat-desktop-${version}-mac-arm64.dmg`.toLowerCase(),
      ]
      matchFallback = (c) => c.lower.endsWith('.dmg') && !c.lower.endsWith('.sha256')
      break
    case 'ios':
      preferredNames = [`aichat-mobile-${version}-ios-unsigned.ipa`.toLowerCase()]
      matchFallback = (c) => c.lower.endsWith('.ipa') && !c.lower.endsWith('.sha256')
      break
  }

  let selected = normalized.find((item) => preferredNames.includes(item.lower))
  if (!selected) {
    selected = normalized.find((item) => matchFallback(item))
  }
  if (!selected) return null

  const checksum = normalized.find((item) => item.lower === `${selected!.lower}.sha256`)
  return {
    asset: {
      name: selected.name,
      url: selected.url,
      size: selected.size,
    },
    checksumUrl: checksum?.url ?? null,
  }
}

export function extractClientReleaseNotes(rawBody: unknown, maxLength = 2000): string {
  if (typeof rawBody !== 'string') return ''
  let text = rawBody.replace(/\r\n/g, '\n').trim()
  if (!text) return ''

  const footerMarker = '\n---\n\n## 四端安装包清单与校验说明'
  const footerIndex = text.indexOf(footerMarker)
  if (footerIndex !== -1) {
    text = text.slice(0, footerIndex).trim()
  } else if (text.startsWith('## 四端安装包清单与校验说明')) {
    text = ''
  }

  text = text.replace(/^##\s+v?\d+\.\d+\.\d+[^\n]*\n+/, '').trim()

  if (maxLength > 0 && text.length > maxLength) {
    text = `${text.slice(0, maxLength).trimEnd()}…`
  }
  return text
}

export function formatAssetSize(bytes: number | null | undefined): string | null {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return null
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const kb = bytes / 1024
  if (kb < 1024) return `${kb >= 10 ? Math.round(kb) : kb.toFixed(1)} KB`
  const mb = kb / 1024
  return `${mb >= 10 ? mb.toFixed(1) : mb.toFixed(2)} MB`
}

export function shouldRunAutoUpdateCheck(options: {
  enabled: boolean
  lastCheckedAt: string | null
  now?: Date
  cooldownMs?: number
}): boolean {
  if (!options.enabled) return false
  if (!options.lastCheckedAt) return true
  const lastMs = Date.parse(options.lastCheckedAt)
  if (!Number.isFinite(lastMs)) return true
  const nowMs = (options.now ?? new Date()).getTime()
  const cooldownMs = options.cooldownMs ?? AUTO_UPDATE_CHECK_COOLDOWN_MS
  if (!Number.isFinite(nowMs)) return true
  if (nowMs - lastMs >= cooldownMs) return true
  // Clock moved backwards dramatically -> allow check again.
  if (nowMs < lastMs - cooldownMs) return true
  return false
}

export function shouldAutoPromptUpdate(options: {
  result: ClientUpdateCheckResult | null
  skippedVersion: string | null
}): boolean {
  if (!options.result || options.result.status !== 'update-available') return false
  const skipped = options.skippedVersion?.trim() || null
  if (!skipped) return true
  return options.result.update.latestVersion !== skipped
}

export type CheckLatestClientUpdateOptions = {
  currentVersion: string
  platform: ClientUpdatePlatform
  arch?: string
  fetchFn?: typeof fetch
  apiUrl?: string
  timeoutMs?: number
  now?: () => Date
}

type GitHubReleaseResponse = {
  tag_name?: unknown
  name?: unknown
  body?: unknown
  html_url?: unknown
  published_at?: unknown
  draft?: unknown
  prerelease?: unknown
  assets?: unknown
}

function fallbackTagReleaseUrl(tagName: string): string {
  return `https://github.com/${DEFAULT_UPDATE_REPO}/releases/tag/${encodeURIComponent(tagName)}`
}

export async function checkLatestClientUpdate(
  options: CheckLatestClientUpdateOptions,
): Promise<ClientUpdateCheckResult> {
  const now = options.now ?? (() => new Date())
  const checkedAt = now().toISOString()
  const currentVersion = options.currentVersion
  const fetchFn = options.fetchFn ?? globalThis.fetch
  const apiUrl = options.apiUrl ?? DEFAULT_RELEASES_API_URL
  const timeoutMs = options.timeoutMs ?? UPDATE_CHECK_TIMEOUT_MS

  const errorResult = (
    code: ClientUpdateErrorCode,
    message: string,
    releaseUrl = DEFAULT_RELEASES_PAGE_URL,
  ): ClientUpdateCheckResult => ({
    status: 'error',
    checkedAt,
    currentVersion,
    code,
    message,
    releaseUrl,
  })

  if (typeof fetchFn !== 'function') {
    return errorResult('network', '当前环境不支持在线更新检测。')
  }

  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort()
  }, timeoutMs)

  try {
    let response: Response
    try {
      response = await fetchFn(apiUrl, {
        method: 'GET',
        headers: {
          Accept: 'application/vnd.github+json',
          'X-GitHub-Api-Version': '2022-11-28',
          'User-Agent': 'AIChat-Client',
        },
        signal: controller.signal,
      })
    } catch (error) {
      if (timedOut) {
        return errorResult('network', '检查更新超时，请稍后重试。')
      }
      return errorResult(
        'network',
        error instanceof Error && error.message
          ? `无法连接更新服务器：${error.message}`
          : '无法连接更新服务器，请检查网络后重试。',
      )
    }

    if (response.status === 403 || response.status === 429) {
      const remaining = response.headers?.get?.('x-ratelimit-remaining')
      if (response.status === 429 || remaining === '0' || response.status === 403) {
        return errorResult('rate-limit', 'GitHub Releases 接口请求过于频繁，请稍后再试。')
      }
    }

    if (response.status === 404) {
      return errorResult('not-found', '尚未找到可用的正式发布版本。', DEFAULT_RELEASES_PAGE_URL)
    }

    if (!response.ok) {
      return errorResult('network', `更新服务器返回异常状态（HTTP ${response.status}）。`)
    }

    let payload: GitHubReleaseResponse | null
    try {
      payload = (await response.json()) as GitHubReleaseResponse | null
    } catch {
      return errorResult('invalid-response', '更新服务器返回了无法解析的响应。')
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return errorResult('invalid-response', '更新服务器返回的数据格式无效。')
    }

    if (payload.draft === true || payload.prerelease === true) {
      return errorResult('invalid-response', '最新发布版本不可用（草稿或预发布版本）。')
    }

    const rawTag = typeof payload.tag_name === 'string' ? payload.tag_name.trim() : ''
    const latestSemver = parseStrictSemver(rawTag)
    if (!rawTag || !latestSemver) {
      return errorResult('invalid-response', '最新发布版本号格式无效。')
    }

    const latestVersion = latestSemver.join('.')
    const tagName = rawTag
    const releaseUrl = isTrustedReleaseUrl(payload.html_url)
      ? payload.html_url.trim()
      : fallbackTagReleaseUrl(tagName)

    const currentSemver = parseLooseSemver(currentVersion)
    if (!currentSemver) {
      return errorResult('invalid-response', '当前客户端版本号格式无效。')
    }

    if (compareSemver(latestSemver, currentSemver) <= 0) {
      return {
        status: 'up-to-date',
        checkedAt,
        currentVersion,
        latestVersion,
        releaseUrl,
      }
    }

    const selected = selectPlatformReleaseAsset(payload.assets, {
      version: latestVersion,
      platform: options.platform,
      arch: options.arch,
    })

    const releaseName =
      typeof payload.name === 'string' && payload.name.trim()
        ? payload.name.trim()
        : `v${latestVersion}`
    const publishedAt =
      typeof payload.published_at === 'string' && payload.published_at.trim()
        ? payload.published_at.trim()
        : null
    const releaseNotes = extractClientReleaseNotes(payload.body)

    return {
      status: 'update-available',
      checkedAt,
      currentVersion,
      update: {
        currentVersion,
        latestVersion,
        tagName,
        releaseName,
        publishedAt,
        releaseNotes,
        releaseUrl,
        downloadUrl: selected?.asset.url ?? null,
        assetName: selected?.asset.name ?? null,
        assetSize: selected?.asset.size ?? null,
        checksumUrl: selected?.checksumUrl ?? null,
      },
    }
  } finally {
    clearTimeout(timer)
  }
}
