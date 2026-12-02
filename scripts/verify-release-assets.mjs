import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { normalizeTagAndVersion, releaseAssetNames } from './extract-release-notes.mjs'

try {
  const [, , rawVersion, directory] = process.argv
  if (!directory) throw new Error('usage: verify-release-assets.mjs <version> <directory>')
  const { version } = normalizeTagAndVersion({ version: rawVersion })
  const names = releaseAssetNames(version)
  const expected = new Set(names.flatMap((name) => [name, `${name}.sha256`]))
  const entries = await readdir(directory, { withFileTypes: true })
  if (entries.length !== expected.size || entries.some((entry) => !entry.isFile() || !expected.has(entry.name))) {
    throw new Error(`unexpected release asset set: ${entries.map((entry) => entry.name).sort().join(', ')}`)
  }

  for (const name of names) {
    const filename = path.join(directory, name)
    const checksum = await readFile(`${filename}.sha256`, 'utf8')
    const match = /^([0-9a-f]{64}) (?: |\*)([^\r\n]+)\r?\n?$/i.exec(checksum)
    if (match?.[2] !== name) throw new Error(`invalid checksum file for ${name}`)
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(filename)) hash.update(chunk)
    if (hash.digest('hex') !== match[1].toLowerCase()) throw new Error(`checksum mismatch for ${name}`)
  }
  process.stdout.write(`${names.join('\n')}\n`)
} catch (error) {
  process.stderr.write(`${error.message}\n`)
  process.exitCode = 1
}
