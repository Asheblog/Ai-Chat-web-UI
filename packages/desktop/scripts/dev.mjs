import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import electronBinary from 'electron'
import { createServer } from 'vite'
import { buildElectron } from './build-electron.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const desktopRoot = path.resolve(__dirname, '..')

const viteServer = await createServer({
  configFile: path.join(desktopRoot, 'vite.config.ts'),
})

await viteServer.listen()

const devUrl = viteServer.resolvedUrls?.local?.[0] ?? viteServer.resolvedUrls?.network?.[0]
if (!devUrl) {
  await viteServer.close()
  throw new Error('Vite dev server started without a resolved URL')
}

try {
  await buildElectron()
} catch (error) {
  await viteServer.close()
  throw error
}

const env = { ...process.env, VITE_DEV_SERVER_URL: devUrl }
delete env.ELECTRON_RUN_AS_NODE

const electronProc = spawn(String(electronBinary), ['.'], {
  cwd: desktopRoot,
  stdio: 'inherit',
  env,
})

let shuttingDown = false

async function cleanup(exitCode = 0) {
  if (shuttingDown) return
  shuttingDown = true
  if (!electronProc.killed && electronProc.exitCode === null) {
    electronProc.kill()
  }
  await viteServer.close().catch(() => {})
  process.exit(exitCode)
}

electronProc.on('exit', (code, signal) => {
  const exitCode = typeof code === 'number' ? code : signal ? 1 : 0
  void cleanup(exitCode)
})

electronProc.on('error', (error) => {
  console.error('Failed to launch Electron:', error)
  void cleanup(1)
})

process.on('SIGINT', () => {
  void cleanup(0)
})

process.on('SIGTERM', () => {
  void cleanup(0)
})
