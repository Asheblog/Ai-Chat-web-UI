# 项目专属规则

公共规则（所有项目通用）见：
- Cursor：`E:\codebase\.cursor\rules\`（Settings → Rules → User File Rules）
- Codex：`~/.codex/AGENTS.md`（全局）

本文件仅保留本项目专属规则。

## Agent skills

### Issue tracker

GitHub Issues（Asheblog/Ai-Chat-web-UI）。See `docs/agents/issue-tracker.md`.

### Triage labels

保留默认五角色标签。See `docs/agents/triage-labels.md`.

### Domain docs

single-context：全仓共用根目录 `GLOSSARY.md`，架构决定放 `docs/adr/`。See `docs/agents/domain.md`.

## 版本同步与统一发布规范

### 服务端与前端版本同步规范（避免显示旧版本）

- 后端版本号单一事实源位于 `packages/backend/src/constants/version.ts`（导出 `APP_SEMVER`、`APP_HEAD_COMMIT`、`APP_HEAD_COMMIT_AT`、`DEFAULT_APP_VERSION` 与 `resolveAppVersion`），根路由 `/`、`AppInfoService`、`HealthService` 与 MCP 客户端握手统一引用该事实源。
- 前端版本标识与关于页更新日志位于 `packages/frontend/src/lib/app-meta.ts`（导出 `APP_RELEASE_VERSION`、`APP_HEAD_COMMIT`、`APP_HEAD_COMMIT_AT`、`APP_VERSION`、`APP_UPDATE_NOTES` 等），`/api/health` 优先读取运行时 `process.env.APP_VERSION` 并回退至 `APP_VERSION`。
- Docker 镜像构建由 `.github/workflows/docker-images.yml` 自动提取版本与提交信息并注入 `APP_VERSION` 与 `NEXT_PUBLIC_APP_*`；未注入时，短 SHA 和北京时间取自引入该版本的提交。**每次合入重大功能或发版前，必须同步更新全仓 `package.json`（根 / `shared` / `backend` / `frontend` / `desktop` / `mobile`）、`packages/mobile/app.json`、后端 `version.ts` 与前端 `app-meta.ts` 的默认兜底版本和更新日志**，防止源码启动或未传环境变量时接口与关于页继续显示旧版本。

### 统一合页发布规范

- 桌面端与移动端合并为单一 GitHub Release 页面发布，不再使用 `desktop-v*` / `mobile-v*` 分离 Tag。
- 统一在 `main` 推送 `vX.Y.Z` Tag，自动触发 `.github/workflows/release.yml` 与 `.github/workflows/docker-images.yml`，产出一个包含 Windows（`.exe`）/ Android（`.apk`）两端安装包及各自 `.sha256` 校验文件的 Release 页面（暂不自动构建 macOS 与 iOS），并同步推送对应 `:vX.Y.Z` Docker 镜像标签。`main` 更新 `:latest`；Tag 构建不覆盖 `:latest`。
- 发布前必须在 `CHANGELOG.md` 维护对应的 `## vX.Y.Z` 章节且保持全仓版本号一致；章节缺失或版本号不一致将被 `scripts/validate-release-versions.mjs` 与 `scripts/extract-release-notes.mjs` 拦截。详见 [ADR-0055](docs/adr/0055-unified-release-and-version-sync.md)。
- **自动打包发版原则**：凡是涉及客户端修复、需要打包分发的功能改动或明确交付的版本更新，在完成评审与合并推送到 `main` 后，**不要再向用户询问是否打标或发版**，直接同步全仓版本号、`packages/mobile/app.json`（递增 Android `versionCode` / iOS `buildNumber`）、`CHANGELOG.md` 及版本基线测试，合入 `main` 后立即打并推送对应的 `vX.Y.Z` Tag 自动触发 `.github/workflows/release.yml` 与 `.github/workflows/docker-images.yml` 构建，最后直接汇报 Tag、Commit SHA 与流水线状态。
