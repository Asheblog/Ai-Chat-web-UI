import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const STRICT_SEMVER_RE = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/
export const STRICT_RELEASE_TAG_RE = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function normalizeTagAndVersion({ tag: rawTag, version: rawVersion } = {}) {
  const cleanedTag = rawTag ? String(rawTag).trim().replace(/^refs\/tags\//, '') : ''
  const cleanedVersion = rawVersion ? String(rawVersion).trim() : ''

  if (!cleanedTag && !cleanedVersion) {
    throw new Error('必须通过 --tag vX.Y.Z 或 --version X.Y.Z 指定发布版本')
  }

  let tag = cleanedTag
  let version = cleanedVersion

  if (tag) {
    if (!STRICT_RELEASE_TAG_RE.test(tag)) {
      throw new Error(`发布 Tag 必须严格匹配 vX.Y.Z，当前收到: ${tag}`)
    }
    const derivedVersion = tag.slice(1)
    if (version && version !== derivedVersion) {
      throw new Error(`--tag (${tag}) 与 --version (${version}) 不一致`)
    }
    version = derivedVersion
  } else {
    if (!STRICT_SEMVER_RE.test(version)) {
      throw new Error(`--version 必须严格匹配 X.Y.Z，当前收到: ${version}`)
    }
    tag = `v${version}`
  }

  return { tag, version }
}

export function parseCliArgs(argv) {
  const options = {
    tag: '',
    version: '',
    changelog: 'CHANGELOG.md',
    out: '',
    checkOnly: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--check-only') {
      options.checkOnly = true
      continue
    }

    const readValue = (flagName) => {
      const eqIdx = arg.indexOf('=')
      if (eqIdx !== -1) {
        const val = arg.slice(eqIdx + 1)
        if (!val) throw new Error(`参数 ${flagName} 不能为空`)
        return val
      }
      const next = argv[i + 1]
      if (next === undefined || next.startsWith('--')) {
        throw new Error(`参数 ${flagName} 缺少值`)
      }
      i += 1
      return next
    }

    if (arg === '--tag' || arg.startsWith('--tag=')) {
      options.tag = readValue('--tag')
    } else if (arg === '--version' || arg.startsWith('--version=')) {
      options.version = readValue('--version')
    } else if (arg === '--changelog' || arg.startsWith('--changelog=')) {
      options.changelog = readValue('--changelog')
    } else if (arg === '--out' || arg.startsWith('--out=')) {
      options.out = readValue('--out')
    } else {
      throw new Error(`未知参数: ${arg}`)
    }
  }

  const { tag, version } = normalizeTagAndVersion({
    tag: options.tag,
    version: options.version,
  })

  return {
    tag,
    version,
    changelog: options.changelog,
    out: options.out,
    checkOnly: options.checkOnly,
  }
}

export function extractChangelogSection(changelogText, version) {
  if (!STRICT_SEMVER_RE.test(String(version ?? ''))) {
    throw new Error(`版本号格式无效: ${version}`)
  }

  const lines = String(changelogText ?? '').replace(/\r\n/g, '\n').split('\n')
  const targetHeadingRe = new RegExp(`^##\\s+v${escapeRegExp(version)}(?:\\s|$|·)`)
  const nextSectionRe = /^##\s+/
  const fenceRe = /^\s*(```|~~~)/

  let inFence = false
  let fenceChar = ''
  let startIndex = -1
  let heading = ''

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]
    const fenceMatch = fenceRe.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1][0]
      if (!inFence) {
        inFence = true
        fenceChar = marker
      } else if (fenceChar === marker) {
        inFence = false
        fenceChar = ''
      }
      continue
    }
    if (inFence) continue

    if (startIndex === -1) {
      if (targetHeadingRe.test(line)) {
        startIndex = i
        heading = line.trim()
      }
    } else if (nextSectionRe.test(line)) {
      const body = lines.slice(startIndex + 1, i).join('\n').trim()
      if (!body) {
        throw new Error(`CHANGELOG.md 中版本 v${version} 的章节内容为空`)
      }
      return { heading, version, body }
    }
  }

  if (startIndex === -1) {
    throw new Error(`CHANGELOG.md 中未找到版本 v${version} 的章节（标题需匹配 ^##\\s+v${version}(?:\\s|$|·)）`)
  }

  const body = lines.slice(startIndex + 1).join('\n').trim()
  if (!body) {
    throw new Error(`CHANGELOG.md 中版本 v${version} 的章节内容为空`)
  }

  return { heading, version, body }
}

export function releaseAssetNames(version) {
  return [
    `aichat-desktop-${version}-win-x64.exe`,
    `aichat-desktop-${version}-mac-arm64.dmg`,
    `aichat-mobile-${version}-android.apk`,
    `aichat-mobile-${version}-ios-unsigned.ipa`,
  ]
}

export function buildUnifiedReleaseNotes({ tag, version, heading, body }) {
  const normalized = normalizeTagAndVersion({ tag, version })
  const sectionHeading = (heading || `## ${normalized.tag}`).trim()
  const sectionBody = String(body ?? '').trim()
  if (!sectionBody) {
    throw new Error(`版本 ${normalized.tag} 的更新日志正文为空`)
  }

  const [windows, macos, android, ios] = releaseAssetNames(normalized.version)
  const assetsTable = [
    '## 四端安装包清单与校验说明',
    '',
    '| 平台 | 安装包 | SHA-256 校验文件 | 说明 |',
    '| --- | --- | --- | --- |',
    `| Windows (x64) | \`${windows}\` | \`${windows}.sha256\` | 未签名 NSIS 安装包 |`,
    `| macOS (Apple Silicon) | \`${macos}\` | \`${macos}.sha256\` | 未签名 DMG 镜像 |`,
    `| Android | \`${android}\` | \`${android}.sha256\` | 免付费自签名或正式证书签名 APK |`,
    `| iOS / iPadOS (arm64) | \`${ios}\` | \`${ios}.sha256\` | 未签名 \`.ipa\`（供侧载安装） |`,
    '',
    '### 安装与签名提示',
    '',
    '- **Windows（`.exe`）**：当前产物未做代码签名，双击安装触发 Microsoft Defender SmartScreen 时，点击「**更多信息 → 仍要运行**」即可继续安装。',
    '- **macOS（`.dmg`）**：当前产物未做代码签名与公证；将应用拖入「应用程序」后首次打开若被 Gatekeeper 拦下，请在「**系统设置 → 隐私与安全性**」中点击「**仍要打开**」。',
    '- **Android（`.apk`）**：未配置仓库正式签名 Secrets 时产物为**免付费自签名构建**，安装时允许「未知来源」即可；每次免密构建生成的临时证书互不相同，**不同证书之间无法覆盖升级**（跨版本安装需先卸载旧包，会清除应用内本地数据）。若仓库配置了全套 `AICHAT_ANDROID_KEYSTORE_*` Secrets，则会强制校验 `app.json` 原证书指纹并支持保留数据覆盖升级。',
    '- **iOS（`.ipa`）**：未签名纯 `.ipa`，请通过 **TrollStore（巨魔）**、**AltStore**、**SideStore**、**Sideloadly** 或 **爱思助手** 侧载安装（无需 $99 Apple Developer 账号）。',
    '- **SHA-256 完整性校验（`*.sha256`）**：建议将安装包与同名 `.sha256` 文件下载至同一目录后核对摘要：',
    '  - Linux / Git Bash：`sha256sum -c <文件名>.sha256`',
    '  - macOS：`shasum -a 256 -c <文件名>.sha256`',
    '  - Windows PowerShell：`Get-FileHash -Algorithm SHA256 <文件名>`（核对 `.sha256` 文件首列哈希）',
  ].join('\n')

  return `${sectionHeading}\n\n${sectionBody}\n\n---\n\n${assetsTable}\n`
}

export function runCli(argv = process.argv.slice(2), cwd = process.cwd()) {
  const opts = parseCliArgs(argv)
  const changelogPath = path.resolve(cwd, opts.changelog)
  if (!fs.existsSync(changelogPath)) {
    throw new Error(`未找到更新日志文件: ${changelogPath}`)
  }
  const changelogText = fs.readFileSync(changelogPath, 'utf8')
  const section = extractChangelogSection(changelogText, opts.version)

  if (opts.checkOnly) {
    process.stdout.write(`Verified ${opts.tag} release notes in ${opts.changelog}: ${section.heading}\n`)
    return section
  }

  const notes = buildUnifiedReleaseNotes({
    tag: opts.tag,
    version: opts.version,
    heading: section.heading,
    body: section.body,
  })

  if (opts.out) {
    const outPath = path.resolve(cwd, opts.out)
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, notes, 'utf8')
  } else {
    process.stdout.write(notes)
  }

  return { ...section, notes }
}

function isDirectCliRun() {
  if (!process.argv[1]) return false
  try {
    return fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))
  }
}

if (isDirectCliRun()) {
  try {
    runCli()
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`::error::${message}\n`)
    process.exit(1)
  }
}
