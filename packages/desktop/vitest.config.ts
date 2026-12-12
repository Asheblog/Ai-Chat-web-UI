import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'
import react from '@vitejs/plugin-react'
import { createDesktopWebSettingsResolve } from './vite-resolve.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const { alias, dedupe } = createDesktopWebSettingsResolve(__dirname)

export default defineConfig({
  plugins: [react()],
  resolve: { alias, dedupe },
  test: {
    environment: 'node',
    globals: true,
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
  },
})
