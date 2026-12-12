import path from 'node:path'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

/**
 * 桌面端直接复用 `packages/frontend` 的完整设置界面（个人 + 管理员的系统设置）。
 *
 * 关键约束（ADR 0053 / ADR 0056）：
 * 1. 前端源码只在这里被引入，不拷贝、不分叉，保证 Web 与桌面永远是同一份 UI；
 * 2. 渲染进程仍然是严格沙箱，所有网络请求都走主进程 `apiProxy`；
 * 3. `packages/frontend` 里少量 Next.js / 浏览器 Cookie 依赖由 shim 或适配器接管。
 */

/** 前端 React 相关依赖必须在桌面 workspace 内部解析，避免同一棵 React 被加载两次。 */
const SHARED_RUNTIME_PACKAGES = ['react', 'react-dom']

function resolveFromDesktop(desktopRoot, pkg) {
  return require.resolve(pkg, { paths: [desktopRoot] })
}

/** 精确匹配 react / react-dom 及其子路径，统一指到桌面端自己的副本。 */
function runtimeAliases(desktopRoot) {
  const alias = []
  for (const pkg of SHARED_RUNTIME_PACKAGES) {
    alias.push({ find: new RegExp(`^${pkg}$`), replacement: resolveFromDesktop(desktopRoot, pkg) })
    alias.push({
      find: new RegExp(`^${pkg}/(.*)$`),
      replacement: path.join(path.dirname(resolveFromDesktop(desktopRoot, `${pkg}/package.json`)), '$1'),
    })
  }
  return alias
}

/**
 * 返回 Vite / Vitest 共用的 resolve 配置。
 * 别名顺序很重要：具体的前端内部模块要排在通用的 `@` 之前。
 */
export function createDesktopWebSettingsResolve(desktopRoot) {
  const shim = (name) => path.resolve(desktopRoot, 'src/renderer/web-settings', name)
  const nextShim = (name) => path.resolve(desktopRoot, 'src/renderer/web-settings/shims', name)

  const alias = [
    // 前端内部模块的跨端适配器（必须早于通用 `@`）。
    { find: /^@\/lib\/api$/, replacement: shim('desktop-http-client.ts') },
    { find: /^@\/lib\/http\/auth-refresh$/, replacement: shim('desktop-auth-refresh.ts') },
    { find: /^@\/lib\/avatar-image-cache$/, replacement: shim('desktop-avatar-cache.ts') },
    // Next.js / next-themes 的最小实现。
    { find: /^next\/dynamic$/, replacement: nextShim('next-dynamic.tsx') },
    { find: /^next\/link$/, replacement: nextShim('next-link.tsx') },
    { find: /^next\/navigation$/, replacement: nextShim('next-navigation.ts') },
    { find: /^next-themes$/, replacement: nextShim('next-themes.tsx') },
    ...runtimeAliases(desktopRoot),
    // 其余 `@/...` 全部指向 Web 前端源码，零拷贝复用设置界面。
    { find: /^@\//, replacement: `${path.resolve(desktopRoot, '../frontend/src')}/` },
  ]

  return {
    alias,
    dedupe: ['react', 'react-dom', 'zustand', 'lucide-react', 'axios'],
  }
}

/**
 * 前端源码里有少量 `process.env.NEXT_PUBLIC_*` / `process.env.NODE_ENV` 引用。
 * Electron 渲染进程没有 `process`，必须在构建期静态替换，否则打包后会直接抛错。
 */
export function createDesktopDefine(mode) {
  return {
    'process.env.NEXT_PUBLIC_API_URL': JSON.stringify('/api'),
    'process.env.NEXT_PUBLIC_DEBUG': JSON.stringify('false'),
    'process.env.NEXT_PUBLIC_APP_HEAD_COMMIT': JSON.stringify(''),
    'process.env.NEXT_PUBLIC_APP_HEAD_COMMIT_AT': JSON.stringify(''),
    'process.env.NEXT_PUBLIC_APP_VERSION': JSON.stringify(''),
    'process.env.NODE_ENV': JSON.stringify(mode === 'development' ? 'development' : 'production'),
  }
}
