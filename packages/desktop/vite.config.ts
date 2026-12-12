import path from 'node:path'
import { fileURLToPath } from 'node:url'
import react from '@vitejs/plugin-react'
import { defineConfig } from 'vite'
import { createDesktopDefine, createDesktopWebSettingsResolve } from './vite-resolve.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const { alias, dedupe } = createDesktopWebSettingsResolve(__dirname)

export default defineConfig(({ mode }) => ({
  root: path.resolve(__dirname, 'src/renderer'),
  base: './',
  plugins: [react()],
  resolve: { alias, dedupe },
  define: createDesktopDefine(mode),
  server: {
    // 开发态需要读取 packages/frontend 的源码，放开 workspace 根目录。
    fs: { allow: [path.resolve(__dirname, '..')] },
  },
  build: {
    outDir: path.resolve(__dirname, 'dist-renderer'),
    emptyOutDir: true,
  },
}))
