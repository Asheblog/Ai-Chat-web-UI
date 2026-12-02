import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildUnifiedReleaseNotes,
  extractChangelogSection,
  parseCliArgs,
} from './extract-release-notes.mjs'
import {
  parseReleaseTag,
  validateReleaseVersions,
} from './validate-release-versions.mjs'

function makeFixtureRepo(version = '2.2.0') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aichat-release-scripts-'))
  const write = (rel, content) => {
    const full = path.join(dir, rel)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, content, 'utf8')
  }

  write('package.json', JSON.stringify({ name: 'aichat', version }))
  write('packages/shared/package.json', JSON.stringify({ name: '@aichat/shared', version }))
  write('packages/backend/package.json', JSON.stringify({ name: '@aichat/backend', version }))
  write('packages/frontend/package.json', JSON.stringify({ name: '@aichat/frontend', version }))
  write('packages/desktop/package.json', JSON.stringify({ name: '@aichat/desktop', version }))
  write('packages/mobile/package.json', JSON.stringify({ name: '@aichat/mobile', version }))
  write(
    'packages/mobile/app.json',
    JSON.stringify({
      expo: {
        version,
        android: { package: 'com.aichat.mobile', versionCode: 8 },
        ios: { bundleIdentifier: 'com.aichat.mobile', buildNumber: '8' },
      },
    }),
  )
  write(
    'packages/backend/src/constants/version.ts',
    `export const APP_SEMVER = '${version}'\n`,
  )
  write(
    'packages/frontend/src/lib/app-meta.ts',
    `export const APP_RELEASE_VERSION = '${version}'\n`,
  )
  write(
    'CHANGELOG.md',
    [
      '# 更新日志',
      '',
      '## 未发布',
      '',
      '## v2.2.0 · 2026-12-02',
      '',
      '### 核心功能',
      '- 新增统一发布与版本同步。',
      '',
      '## v1.9.0 · 2026-02-19',
      '',
      '- 旧版本日志',
      '',
    ].join('\n'),
  )
  return dir
}

test('extractChangelogSection extracts matching heading until next h2 section', () => {
  const changelog = [
    '# 更新日志',
    '',
    '## 未发布',
    '',
    '## v2.2.0 · 2026-12-02',
    '',
    '### 核心功能',
    '- 第一项',
    '',
    '```md',
    '## fake heading inside code block',
    '```',
    '',
    '- 第二项',
    '',
    '## v1.9.0 · 2026-02-19',
    '- 旧条目',
  ].join('\n')

  const extracted = extractChangelogSection(changelog, '2.2.0')
  assert.equal(extracted.heading, '## v2.2.0 · 2026-12-02')
  assert.match(extracted.body, /### 核心功能/)
  assert.match(extracted.body, /- 第二项/)
  assert.doesNotMatch(extracted.body, /旧条目/)
})

test('extractChangelogSection rejects missing or empty sections', () => {
  assert.throws(
    () => extractChangelogSection('# 更新日志\n\n## v1.9.0\n- x\n', '2.2.0'),
    /未找到版本 v2\.2\.0/,
  )
  assert.throws(
    () => extractChangelogSection('# 更新日志\n\n## v2.2.0\n\n## v1.9.0\n- x\n', '2.2.0'),
    /章节内容为空/,
  )
})

test('buildUnifiedReleaseNotes appends four-platform artifact table and install guidance', () => {
  const notes = buildUnifiedReleaseNotes({
    tag: 'v2.2.0',
    version: '2.2.0',
    heading: '## v2.2.0 · 2026-12-02',
    body: '- 统一合页发布',
  })

  assert.match(notes, /## v2\.2\.0 · 2026-12-02/)
  assert.match(notes, /- 统一合页发布/)
  assert.match(notes, /aichat-desktop-2\.2\.0-win-x64\.exe/)
  assert.match(notes, /aichat-desktop-2\.2\.0-mac-arm64\.dmg/)
  assert.match(notes, /aichat-mobile-2\.2\.0-android\.apk/)
  assert.match(notes, /aichat-mobile-2\.2\.0-ios-unsigned\.ipa/)
  assert.match(notes, /\.sha256/)
  assert.match(notes, /SmartScreen/)
  assert.match(notes, /Gatekeeper/)
  assert.match(notes, /AICHAT_ANDROID_KEYSTORE_\*/)
  assert.match(notes, /TrollStore/)
})

test('release asset gate rejects wrong names and mismatched checksums', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aichat-release-assets-'))
  t.after(() => fs.rmSync(dir, { recursive: true }))
  const script = new URL('./verify-release-assets.mjs', import.meta.url)
  const names = [
    'aichat-desktop-2.2.0-win-x64.exe',
    'aichat-desktop-2.2.0-mac-arm64.dmg',
    'aichat-mobile-2.2.0-android.apk',
    'aichat-mobile-2.2.0-ios-unsigned.ipa',
  ]
  // SHA-256 of the bytes 'abc'.
  const checksum = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
  for (const name of names) {
    fs.writeFileSync(path.join(dir, name), 'abc')
    fs.writeFileSync(path.join(dir, `${name}.sha256`), `${checksum}  ${name}\n`)
  }
  const runGate = () => spawnSync(process.execPath, [fileURLToPath(script), '2.2.0', dir], { encoding: 'utf8' })
  const valid = runGate()
  assert.equal(valid.status, 0, valid.stderr)
  assert.deepEqual(valid.stdout.trim().split(/\r?\n/), names)

  const installer = path.join(dir, names[0])
  fs.renameSync(installer, `${installer}.wrong.exe`)
  assert.match(runGate().stderr, /unexpected release asset set/)
  fs.renameSync(`${installer}.wrong.exe`, installer)
  fs.writeFileSync(`${installer}.sha256`, `${checksum}  ${names[1]}\n`)
  assert.match(runGate().stderr, /invalid checksum file/)
  fs.writeFileSync(`${installer}.sha256`, `${checksum}  ${names[0]}\n`)
  fs.appendFileSync(installer, '!')
  assert.match(runGate().stderr, /checksum mismatch/)
})


test('parseCliArgs validates flags and tag/version consistency', () => {
  assert.deepEqual(
    parseCliArgs(['--tag', 'v2.2.0', '--version', '2.2.0', '--check-only']),
    {
      tag: 'v2.2.0',
      version: '2.2.0',
      changelog: 'CHANGELOG.md',
      out: '',
      checkOnly: true,
    },
  )
  assert.throws(
    () => parseCliArgs(['--tag', 'v2.2.0', '--version', '2.1.0']),
    /不一致/,
  )
  assert.throws(
    () => parseCliArgs(['--tag', 'desktop-v2.2.0']),
    /严格匹配 vX\.Y\.Z/,
  )
})

test('parseReleaseTag enforces strict vX.Y.Z semver without leading zeros or prefixes', () => {
  assert.deepEqual(parseReleaseTag('refs/tags/v2.2.0'), { tag: 'v2.2.0', version: '2.2.0' })
  assert.deepEqual(parseReleaseTag('v0.10.3'), { tag: 'v0.10.3', version: '0.10.3' })
  assert.throws(() => parseReleaseTag('desktop-v2.2.0'), /严格匹配 vX\.Y\.Z/)
  assert.throws(() => parseReleaseTag('mobile-v2.2.0'), /严格匹配 vX\.Y\.Z/)
  assert.throws(() => parseReleaseTag('v02.2.0'), /严格匹配 vX\.Y\.Z/)
  assert.throws(() => parseReleaseTag('v2.2.0-rc1'), /严格匹配 vX\.Y\.Z/)
})

test('validateReleaseVersions passes when all 9 locations and mobile IDs match, and fails on any drift', () => {
  const dir = makeFixtureRepo('2.2.0')
  try {
    const ok = validateReleaseVersions({ rawRef: 'refs/tags/v2.2.0', rootDir: dir })
    assert.equal(ok.tag, 'v2.2.0')
    assert.equal(ok.version, '2.2.0')
    assert.equal(ok.checkedCount, 9)
    assert.deepEqual(ok.mobile, {
      androidPackage: 'com.aichat.mobile',
      androidVersionCode: 8,
      iosBundleIdentifier: 'com.aichat.mobile',
      iosBuildNumber: '8',
    })

    // Introduce drift in backend version.ts and missing bundleIdentifier
    fs.writeFileSync(
      path.join(dir, 'packages/backend/src/constants/version.ts'),
      `export const APP_SEMVER = '2.1.0'\n`,
      'utf8',
    )
    fs.writeFileSync(
      path.join(dir, 'packages/mobile/app.json'),
      JSON.stringify({
        expo: {
          version: '2.2.0',
          android: { package: 'com.aichat.mobile', versionCode: 8 },
          ios: { bundleIdentifier: '', buildNumber: '8' },
        },
      }),
      'utf8',
    )

    assert.throws(
      () => validateReleaseVersions({ rawRef: 'v2.2.0', rootDir: dir }),
      (err) => {
        assert.match(err.message, /APP_SEMVER/)
        assert.match(err.message, /bundleIdentifier/)
        return true
      },
    )

    // CLI integration check for extract-release-notes.mjs
    const scriptPath = path.resolve('scripts/extract-release-notes.mjs')
    const outFile = path.join(dir, 'release-notes.md')
    const checkOnly = spawnSync(
      process.execPath,
      [scriptPath, '--tag', 'v2.2.0', '--version', '2.2.0', '--changelog', 'CHANGELOG.md', '--check-only'],
      { cwd: dir, encoding: 'utf8' },
    )
    assert.equal(checkOnly.status, 0, checkOnly.stderr)

    const writeOut = spawnSync(
      process.execPath,
      [scriptPath, '--tag', 'v2.2.0', '--version', '2.2.0', '--changelog', 'CHANGELOG.md', '--out', 'release-notes.md'],
      { cwd: dir, encoding: 'utf8' },
    )
    assert.equal(writeOut.status, 0, writeOut.stderr)
    const rendered = fs.readFileSync(outFile, 'utf8')
    assert.match(rendered, /新增统一发布与版本同步/)
    assert.match(rendered, /aichat-desktop-2\.2\.0-win-x64\.exe/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
