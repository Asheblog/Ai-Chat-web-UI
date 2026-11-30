import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(__dirname, '..')

export async function buildElectron() {
  const outDir = path.join(desktopRoot, 'dist-electron')
  await fs.rm(outDir, { recursive: true, force: true })
  await fs.mkdir(outDir, { recursive: true })

  await Promise.all([
    build({
      entryPoints: [path.join(desktopRoot, 'src/main/index.ts')],
      outfile: path.join(outDir, 'main.mjs'),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      external: ['electron'],
      sourcemap: true,
      logLevel: 'info',
    }),
    build({
      entryPoints: [path.join(desktopRoot, 'src/preload/index.ts')],
      outfile: path.join(outDir, 'preload.cjs'),
      bundle: true,
      platform: 'node',
      format: 'cjs',
      target: 'node22',
      external: ['electron'],
      sourcemap: true,
      logLevel: 'info',
    }),
  ])
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  await buildElectron()
}
