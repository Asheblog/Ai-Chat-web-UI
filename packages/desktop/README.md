# AI Chat 桌面客户端（独立原生版）

AI Chat 桌面客户端基于 Electron、React 18、Vite 与 TypeScript 构建，遵循 **Ink & Mist** 浅色雾纸 / 深色墨绿视觉规范，可直接连接你自部署的 AI Chat 服务端（含 `ENABLE_CORS=false` 的同源部署），无需在服务器开启 CORS。首版支持 **Windows x64** 与 **Apple Silicon macOS**。

## 核心特性

- **多服务器档案与安全凭据隔离**：连接页提供 `https://` / `http://` 协议选择器与粘贴完整 URL 自动识别，支持自定义端口及部署子路径；通过 `/api/settings/health` 与 `/api/settings/branding` 探针校验服务端并缓存各站点品牌名与品牌色。Bearer 登录令牌由 Electron 主进程经系统 `safeStorage` 按服务器档案加密隔离存储，不进入渲染进程或 `localStorage`；非回环 `http://` 首次连接需确认安全提示。支持从旧版单站点 `server.json` 自动迁移一次。
- **完整对话与研究工作台**：会话搜索、分组（置顶 / 今天 / 最近 7 天 / 更早）、新建、重命名、清空与删除；Model + 6 档 Reasoning Effort 组合选择器；可折叠的 CoT 思维链时间轴、`Stop Tools` 与详情下钻弹窗；深度研究计划确认卡（批准 / 调整 / 取消 / 继续）；本地打包 KaTeX 公式、GFM 表格、代码高亮与一键复制（无外部 CDN）。
- **多模态与文件分析**：支持原生选择图片、剪贴板粘贴图片、文件拖放上传、会话工作区文件（供 Python 沙箱分析）与 RAG 知识库文档、知识库 / Skill / MCP 会话扩展管理、图片灯箱预览（缩放 / 复制 / 另存为）及产物文件下载。
- **桌面原生交互与快捷键**：
  - `Cmd/Ctrl + N`：新建对话
  - `Cmd/Ctrl + B`：切换侧边栏
  - `Cmd/Ctrl + K`：聚焦会话搜索
  - `Cmd/Ctrl + ,`：打开设置
  - `Cmd/Ctrl + Shift + L`：管理 / 切换服务器
  - `Cmd/Ctrl + Shift + R`：刷新当前会话与工作区数据
  - 支持 `Enter` / `Ctrl+Enter` 发送模式切换与生成完成失焦桌面通知；设置页支持受保护的服务端个人偏好同步与主题切换（跟随系统 / 浅色 / 深色 / 同步品牌色）。
  - 关闭窗口默认最小化到系统托盘（可在设置页「关闭窗口时最小化到托盘」关闭）：后台生成继续进行、完成通知照常弹出；单击托盘图标（macOS 为双击）快速唤回主窗口，右键托盘菜单可「显示主窗口 / 新建对话 / 退出」彻底退出应用。平台不支持托盘时会自动退回真正的窗口关闭，避免窗口被隐藏后无处唤回。

若系统暂时无法加密凭据，客户端会拒绝登录，不会将令牌以明文保存。升级时旧明文记录会被忽略并尝试清除；请在系统加密可用后重新登录。

断线或离开聊天视图只结束本地接收，服务端仍继续生成。桌面端暂不自动续接流；返回会话后可刷新查看已保存的内容。「停止生成」会请求中止本次运行，「停止工具」仅阻止后续工具调用。

## 下载与本地构建

从 [Desktop CI](https://github.com/Asheblog/Ai-Chat-web-UI/actions/workflows/desktop-ci.yml) 的运行详情或 [GitHub Releases](https://github.com/Asheblog/Ai-Chat-web-UI/releases) 下载对应平台的安装包。当前产物未做代码签名：Windows 双击 `.exe` 并选择目录，SmartScreen 提示时点「更多信息 → 仍要运行」；macOS 打开 `.dmg` 后将应用拖到「应用程序」，首次启动若被拦下，去「系统设置 → 隐私与安全性」点「仍要打开」。

在仓库根目录使用 **Node.js 22 LTS（≥22.12）** 与 **pnpm 8.15.0**：

```sh
pnpm install --frozen-lockfile
pnpm --filter @aichat/shared build
pnpm desktop:type-check
pnpm desktop:test
pnpm desktop:dev      # 启动 Vite 开发服务器 + Electron 主进程
pnpm desktop:build    # 打包 dist-electron/* 与 dist-renderer/*
pnpm --filter @aichat/desktop dist:win  # 在 Windows 构建 x64 NSIS 安装包
pnpm --filter @aichat/desktop dist:mac  # 在 macOS 构建 Apple Silicon DMG
```

安装包输出到 `packages/desktop/dist/`。改图标时更新 [Figma 组件](https://www.figma.com/design/PTSZ16kK9wNhIWi4MUNzwC/?node-id=3-286) 和 [SVG 源图](build/icon.svg)，再运行 `python packages/desktop/build/make-icons.py`（需要 Pillow 和 Chromium 系浏览器）。

## 正式发布（统一 vX.Y.Z 合页发布）

自 v2.2.0 起，桌面端与移动端合并至统一的 [Release 工作流](../../.github/workflows/release.yml) 发布（不再使用独立 `desktop-v*` / `mobile-v*` Tag）。推送指向 `main` 已合入提交的 `vX.Y.Z` Tag（例如 `v2.2.0`，或通过 `workflow_dispatch` 指定已有 Tag），工作流会先校验全仓版本号（根 `package.json`、`@aichat/shared`、`@aichat/backend`、`@aichat/frontend`、`packages/desktop/package.json`、`packages/mobile/package.json`、`packages/mobile/app.json` 及后端/前端默认版本常量）与 `CHANGELOG.md` 中对应 `## vX.Y.Z` 章节一致，再并行构建四端产物并由 `publish` 任务在同一 GitHub Release 页面发布 Windows x64 `.exe`、macOS arm64 `.dmg`、Android `.apk`、iOS `.ipa` 及其 `.sha256` 校验文件（同时触发 Docker 镜像打上 `:vX.Y.Z` 标签）。

桌面端当前继续不签名也不公证（见 [ADR 0050](../../docs/adr/0050-desktop-release-ships-unsigned-artifacts.md) 与 [ADR 0053](../../docs/adr/0053-desktop-standalone-ink-mist-client.md)），统一发布作业不再受旧 `desktop-signing-*` Environment Tag 规则拦截；两个 Environment 与下表 7 个 Secret 名称保留在仓库设置里、凭据留空，未来恢复签名时可配好对应凭据并在工作流中启用签名与校验步骤。

| Environment | 恢复签名时配置的 Secrets |
| --- | --- |
| `desktop-signing-windows` | `WIN_CSC_LINK`（base64 PFX）、`WIN_CSC_KEY_PASSWORD` |
| `desktop-signing-macos` | `CSC_LINK`（base64 Developer ID Application .p12）、`CSC_KEY_PASSWORD`、`APPLE_ID`、`APPLE_APP_SPECIFIC_PASSWORD`、`APPLE_TEAM_ID` |
