---
status: accepted
---

# 桌面端重构为独立 Ink & Mist 原生 Electron 客户端

> 桌面正式发布入口见 [ADR-0055](0055-unified-release-and-version-sync.md)。本记录中的桌面客户端架构与未签名分发策略继续有效。

## 背景

[ADR 0049](0049-desktop-reuses-hosted-web-and-separates-release.md) 曾决定桌面端只作为 Electron `WebContentsView` 外壳直接加载已部署站点，但在实际使用中存在以下限制：

1. **体验与移动端割裂**：依赖服务端当前部署的前端版本与页面路由，无法使用原生的桌面级侧栏快捷键、系统文件选择/拖放/剪贴板粘贴、原生通知与统一多服务器切换面板。
2. **本地与反代兼容脆弱**：旧连接探针需要分别识别前端 `/api/health` 与分流代理 `/main`，站点加载后的会话、字体与局部样式也无法与客户端本地窗口外观、Ink & Mist 亮暗主题和桌面默认偏好统一协同。
3. **跨端契约未充分复用**：仓库已将流式解析、CoT 时间轴、品牌主题、LaTeX 归一化、图片限制与系统设置编解码收敛到 `@aichat/shared`，移动端已基于该契约实现完整原生客户端（[ADR 0051](0051-mobile-cross-platform-ink-mist-and-unsigned-ci.md)）。

## 决策

1. **独立的 React 18 + Vite + TypeScript 原生桌面端**：
   - `packages/desktop` 由薄外壳升级为独立的本地渲染器 + Electron 主进程应用（版本号升至 `1.0.0`），移除旧 `WebContentsView` 远程页面挂载与 `ui/connection.*` 外壳页面。
   - 渲染器直接构建自 `src/renderer`（Vite 7 + React 18），复用 `@aichat/shared`（SSE 解析、CoT 时间轴、流式归约、品牌主题、LaTeX 归一化、设置编解码、图片限制与搜索范围契约），视觉完全遵循 [ADR 0042](0042-ink-and-mist-neutral-first-design-system.md) 的 Ink & Mist 浅色雾纸与深色墨绿规范，并支持同步服务端 `/api/settings/branding` 品牌名称与品牌色。
   - 补齐与移动端对齐的全部业务能力，并加入桌面端专属交互：多服务器切换与管理、会话分组/置顶/搜索/重命名/清空、Model + 6 档 Reasoning Effort 组合选择器（[ADR 0045](0045-composer-write-first-model-effort-and-tool-disclosure.md)）、CoT 过程时间轴与详情弹窗、`Stop Tools`、`ResearchPlanApprovalCard`、本地打包 KaTeX 数学公式与代码高亮（无外部 CDN）、图片与工作区/RAG 文档上传（支持原生选择器、剪贴板粘贴图片与拖拽上传）、图片灯箱（复制/另存为）、快捷键（`Cmd/Ctrl+N` 新建、`Cmd/Ctrl+B` 侧栏、`Cmd/Ctrl+K` 搜索、`Cmd/Ctrl+,` 设置、`Cmd/Ctrl+Shift+L` 管理服务器、`Cmd/Ctrl+Shift+R` 刷新数据）、发送键模式（`Enter` / `Ctrl+Enter`）、失焦系统通知与受保护的个人设置同步。

2. **主进程 CORS-free API / SSE / 媒体代理与安全隔离**：
   - 渲染器在严格沙箱（`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`、`webSecurity: true`）与严格 CSP 下运行，绝不持有明文 Bearer Token，也不向 `localStorage` 写入凭据。
   - 渲染器通过 `contextBridge` 暴露的 `window.aichatDesktop` IPC 桥接发起全部网络请求；主进程通过 `assertTrustedSender` 校验发送方 `webContents`、`mainFrame` 与本地/开发页面来源。
   - 主进程使用 `session.fromPartition('desktop-api').fetch` 转发 REST JSON、Multipart 文件上传与 SSE 流式请求（绕过 Chromium 渲染进程 CORS 限制，从而兼容默认 `ENABLE_CORS=false` 的部署实例，同时继承系统证书信任链与系统代理）。
   - 静态与鉴权媒体资源统一由主进程注册的特权协议 `aichat-media://asset?profileId=...&url=...` 代理读取；主进程采用 `redirect: 'manual'` 逐跳校验重定向，仅当目标 `origin` 与对应服务器配置完全同源时才附带 `Authorization: Bearer` 头，防止跨源重定向泄露令牌。

3. **多服务器持久化、`safeStorage` 按站令牌隔离与旧版迁移**：
   - 主进程使用原子写入（`.tmp` + `rename`）在 `userData` 下维护 `server-profiles.json`、`preferences.json` 与经显示器工作区钳制的 `window-state.json`。
   - 首次读取 `server-profiles.json` 遇到 `ENOENT` 时，执行一次性迁移：若存在旧版 `server.json`（`{ origin, allowInsecure }`），自动导入为首个 `ServerProfile`；一旦 `server-profiles.json` 已创建，用户清空服务器后不再复活旧配置。
   - 认证令牌按 `profileId` 隔离存储于 `auth-tokens.json`，优先使用 Electron `safeStorage` 加密存储并由串行异步队列保护并发写入；收到服务端 401 时通过原子 `clearTokenIfCurrent(profileId, expectedToken)` 清理失效凭证，避免并发请求下的 TOCTOU 误删。
   - 保留 HTTPS 证书校验与非回环 HTTP 首次连接风险确认弹窗；连接探针统一检查 `/api/settings/health`（支持 `http://` / `https://` 与部署子路径，并附带 `/api/settings/branding`）。

4. **全量打包依赖与未签名 CI / 发布延续**：
   - 主进程与预加载脚本使用 `esbuild` 打包为 `dist-electron/main.mjs`（ESM）与 `dist-electron/preload.cjs`（CJS），渲染器与 KaTeX 样式/字体通过 Vite 打包至 `dist-renderer/`；`packages/desktop/package.json` 仅声明 `devDependencies` 而不设运行时 `dependencies`，使 `electron-builder` 不会把 pnpm workspace 符号链接打入 `app.asar`。
   - `desktop-ci.yml` 与 `desktop-release.yml` 在 `pnpm install --frozen-lockfile` 后先构建 `@aichat/shared` 并执行 `desktop type-check` 与 `vitest` 测试，Windows x64 NSIS 与 macOS Apple Silicon DMG 仍延续 [ADR 0050](0050-desktop-release-ships-unsigned-artifacts.md) 的未签名产物策略与 `desktop-vX.Y.Z` 发布门禁。

## 替代关系

本决定替代 [ADR 0049](0049-desktop-reuses-hosted-web-and-separates-release.md) 中「桌面端通过 `WebContentsView` 直接加载已部署 Web 界面与 Cookie 登录」的架构决策；[ADR 0049](0049-desktop-reuses-hosted-web-and-separates-release.md) 与 [ADR 0050](0050-desktop-release-ships-unsigned-artifacts.md) 确立的测试包/正式发布分离及未签名分发约束继续生效。
