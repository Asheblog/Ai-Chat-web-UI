import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const STRICT_RELEASE_TAG_RE = /^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/

export function parseReleaseTag(rawRef) {
  const input = String(rawRef ?? '').trim()
  if (!input) {
    throw new Error('缺少发布 Tag（请传入 vX.Y.Z 参数或设置 GITHUB_REF）')
  }

  const tag = input.replace(/^refs\/tags\//, '')
  const match = STRICT_RELEASE_TAG_RE.exec(tag)
  if (!match) {
    throw new Error(`发布 Tag 必须严格匹配 vX.Y.Z（无前导零或后缀），当前收到: ${tag}`)
  }

  return {
    tag,
    version: `${match[1]}.${match[2]}.${match[3]}`,
  }
}

export function readJsonFile(filePath) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`文件不存在: ${filePath}`)
  }
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(`JSON 解析失败 (${filePath}): ${message}`)
  }
}

export function extractExportedStringConst(source, constName, fileLabel) {
  const re = new RegExp(`export\\s+const\\s+${constName}\\s*(?::\\s*string\\s*)?=\\s*(['"])([^'"]+)\\1`)
  const match = re.exec(source)
  if (!match) {
    throw new Error(`${fileLabel} 缺少字符串常量导出: ${constName}`)
  }
  return match[2]
}

export function validateReleaseVersions({ rawRef, rootDir = process.cwd() }) {
  const { tag, version } = parseReleaseTag(rawRef)
  const errors = []

  const packageChecks = [
    { relPath: 'package.json', expectedName: 'aichat' },
    { relPath: 'packages/shared/package.json', expectedName: '@aichat/shared' },
    { relPath: 'packages/backend/package.json', expectedName: '@aichat/backend' },
    { relPath: 'packages/frontend/package.json', expectedName: '@aichat/frontend' },
    { relPath: 'packages/desktop/package.json', expectedName: '@aichat/desktop' },
    { relPath: 'packages/mobile/package.json', expectedName: '@aichat/mobile' },
  ]

  for (const { relPath, expectedName } of packageChecks) {
    const fullPath = path.join(rootDir, relPath)
    try {
      const pkg = readJsonFile(fullPath)
      if (pkg?.name !== expectedName) {
        errors.push(`${relPath}: name 应为 ${expectedName}，实际为 ${pkg?.name ?? '<missing>'}`)
      }
      if (pkg?.version !== version) {
        errors.push(`${relPath}: version 应为 ${version}，实际为 ${pkg?.version ?? '<missing>'}`)
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }

  let mobileMeta = null
  const appJsonRel = 'packages/mobile/app.json'
  const appJsonPath = path.join(rootDir, appJsonRel)
  try {
    const appJson = readJsonFile(appJsonPath)
    const expo = appJson?.expo
    if (expo?.version !== version) {
      errors.push(`${appJsonRel}: expo.version 应为 ${version}，实际为 ${expo?.version ?? '<missing>'}`)
    }
    const androidPackage = expo?.android?.package
    const androidVersionCode = expo?.android?.versionCode
    const iosBundleIdentifier = expo?.ios?.bundleIdentifier
    const iosBuildNumber = expo?.ios?.buildNumber

    if (typeof androidPackage !== 'string' || !androidPackage.trim()) {
      errors.push(`${appJsonRel}: 缺少非空的 expo.android.package`)
    }
    if (!Number.isInteger(androidVersionCode) || androidVersionCode <= 0) {
      errors.push(`${appJsonRel}: expo.android.versionCode 必须为正整数，实际为 ${androidVersionCode}`)
    }
    if (typeof iosBundleIdentifier !== 'string' || !iosBundleIdentifier.trim()) {
      errors.push(`${appJsonRel}: 缺少非空的 expo.ios.bundleIdentifier`)
    }
    if (typeof iosBuildNumber !== 'string' || !iosBuildNumber.trim()) {
      errors.push(`${appJsonRel}: 缺少非空字符串 expo.ios.buildNumber`)
    }

    mobileMeta = {
      androidPackage,
      androidVersionCode,
      iosBundleIdentifier,
      iosBuildNumber,
    }
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error))
  }

  const tsVersionChecks = [
    { relPath: 'packages/backend/src/constants/version.ts', constName: 'APP_SEMVER' },
    { relPath: 'packages/frontend/src/lib/app-meta.ts', constName: 'APP_RELEASE_VERSION' },
  ]

  for (const { relPath, constName } of tsVersionChecks) {
    const fullPath = path.join(rootDir, relPath)
    if (!fs.existsSync(fullPath)) {
      errors.push(`文件不存在: ${relPath}`)
      continue
    }
    try {
      const source = fs.readFileSync(fullPath, 'utf8')
      const actual = extractExportedStringConst(source, constName, relPath)
      if (actual !== version) {
        errors.push(`${relPath}: ${constName} 应为 '${version}'，实际为 '${actual}'`)
      }
    } catch (error) {
      errors.push(error instanceof Error ? error.message : String(error))
    }
  }

  if (errors.length > 0) {
    throw new Error(`发布版本校验失败（目标 ${tag}，共 ${errors.length} 项）:\n- ${errors.join('\n- ')}`)
  }

  return {
    tag,
    version,
    checkedCount: packageChecks.length + 1 + tsVersionChecks.length,
    mobile: mobileMeta,
  }
}

export function resolveCliRefArg(argv = process.argv.slice(2), env = process.env) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--tag') {
      return argv[i + 1] ?? ''
    }
    if (arg.startsWith('--tag=')) {
      return arg.slice('--tag='.length)
    }
    if (!arg.startsWith('-')) {
      return arg
    }
  }
  return env.GITHUB_REF ?? ''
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
    const rawRef = resolveCliRefArg()
    const result = validateReleaseVersions({ rawRef, rootDir: process.cwd() })
    process.stdout.write(`${JSON.stringify(result)}\n`)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`::error::${message}\n`)
    process.exit(1)
  }
}
