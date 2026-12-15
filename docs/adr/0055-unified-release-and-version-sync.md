---
status: accepted
---

# 统一合页发布与服务端版本自动同步

## 背景

此前桌面端（`packages/desktop`）与移动端（`packages/mobile`）分别通过 `desktop-v*` 与 `mobile-v*` Tag 触发 `.github/workflows/desktop-release.yml` 与 `.github/workflows/mobile-release.yml`，产出分裂的两个 GitHub Release 页面，且各端版本号长期脱节（桌面 `1.0.x`、移动 `1.0.x`、服务端与 `shared` 停留在 `2.1.0`）。

与此同时，服务端（`packages/backend/src/index.ts`、`app-info-service.ts`、`health-service.ts`、`mcp/runtime/client.ts`）与 Web 前端（`packages/frontend/src/lib/app-meta.ts`、`/api/health`）散落硬编码旧版本与过时提交时间（`2026-08-05 14:37 · 3e16a58`），Docker 构建也未自动提取当前提交与包版本注入镜像；在本地源码启动或未手工传参构建容器时，接口与关于页会持续显示陈旧版本和更新日志。

## 决策

1. **桌面端与移动端合并为单一 `vX.Y.Z` 合页发布**：
   - 新建统一发布工作流 `.github/workflows/release.yml`，删除旧版 `.github/workflows/desktop-release.yml` 与 `.github/workflows/mobile-release.yml`，废止 `desktop-v*` / `mobile-v*` 双 Tag 触发机制。
   - 统一在 `main` 推送 `vX.Y.Z` Tag（或通过 `workflow_dispatch` 指定既有 `vX.Y.Z` Tag），先在 `validate` job 执行三项前置门禁：
     1) 调用 `scripts/validate-release-versions.mjs` 校验根 `package.json`、5 个工作区包（`shared`、`backend`、`frontend`、`desktop`、`mobile`）、`packages/mobile/app.json`（`expo.version`）、`packages/backend/src/constants/version.ts`（`APP_SEMVER`）与 `packages/frontend/src/lib/app-meta.ts`（`APP_RELEASE_VERSION`）共 9 处版本号与 `X.Y.Z` 严格一致；
     2) 调用 `scripts/extract-release-notes.mjs --check-only` 确认 `CHANGELOG.md` 存在非空的 `## vX.Y.Z` 章节；
     3) 确认目标 Tag 提交已进入 `origin/main`。
   - 并行构建 4 端安装包后，在 `publish` job 下载并校验全部 8 个文件（Windows x64 `.exe`、macOS arm64 `.dmg`、Android `.apk`、iOS 未签名 `.ipa` 及各自 `.sha256`），核对每个文件名与 SHA-256。首次发布先创建草稿，集齐八个文件再公开；重跑只补传缺少的文件，不覆盖已有资产。
   - `publish` job 运行在 Linux；移动端 CI 会用 macOS 自带的 `/bin/bash`（Bash 3.2）执行同一发布脚本的回归测试。脚本必须兼容 Bash 3.2，且没有 `sha256sum` 时使用 `shasum -a 256`。
   - **安全与签名策略继承**：保留 [ADR-0050](0050-desktop-release-ships-unsigned-artifacts.md) 桌面端未签名策略（`CSC_IDENTITY_AUTO_DISCOVERY=false`、PE/arm64/`hdiutil`/`.sha256` 校验与 SmartScreen / Gatekeeper 提示）及 [ADR-0027](0027-android-release-uses-self-managed-signing-and-tagged-github-releases.md) / [ADR-0051](0051-mobile-cross-platform-ink-mist-and-unsigned-ci.md) 的 Android 四项 Secrets 三态签名（全配置校验固定证书、全空生成临时证书试装、半配置失败）与未签名 iOS 侧载 IPA；移除旧版绑定 `desktop-v*` Tag 规则的 GitHub Environment 限制，改由 `validate` job 统一守卫。
   - **Windows 与 Android 客户端检查更新**：两个客户端通过 `@aichat/shared/client-update` 查询本项目的正式 GitHub Release，只把当前平台、架构和版本对应的发布资产当作可下载的安装包。用户确认后交由浏览器打开链接，应用不在后台下载安装包，也不自动安装。关闭自动检查不影响手动检查。

2. **服务端与前端版本单一事实源**：
   - 全仓基准版本统一对齐至 `2.2.0`（含移动端 `android.versionCode: 8`、`ios.buildNumber: "8"`）。
   - 后端在 `packages/backend/src/constants/version.ts` 收敛导出 `APP_SEMVER`、`APP_HEAD_COMMIT`、`APP_HEAD_COMMIT_AT`、`DEFAULT_APP_VERSION` 与 `resolveAppVersion(explicit?)`（按 `explicit?.trim() || process.env.APP_VERSION?.trim() || DEFAULT_APP_VERSION` 解析，空白字符串回退默认版本）；根路由 `/`、`AppInfoService`、`HealthService` 统一调用 `resolveAppVersion`，MCP 客户端握手 `clientInfo.version` 引用 `APP_SEMVER`。
   - 前端在 `packages/frontend/src/lib/app-meta.ts` 收敛导出 `APP_RELEASE_VERSION`、`APP_HEAD_COMMIT`、`APP_HEAD_COMMIT_AT`、`APP_VERSION`（支持构建期 `NEXT_PUBLIC_APP_*` 注入并回退 `v${APP_RELEASE_VERSION} · ${APP_HEAD_COMMIT_AT} · ${APP_HEAD_COMMIT}`）与最近 8 条真实提交日志 `APP_UPDATE_NOTES`；`/api/health` 优先读取运行时 `process.env.APP_VERSION?.trim()` 再回退 `APP_VERSION`。

3. **Docker 构建自动版本注入与发版前同步规范**：
   - `.github/workflows/docker-images.yml` 在构建前自动提取 `package.json` 版本号、7 位短 SHA 与北京时间提交时间生成 `APP_VERSION` 与 `NEXT_PUBLIC_APP_*`，分别作为 `build-args` 注入 `packages/backend/Dockerfile` 与 `packages/frontend/Dockerfile`（放在业务源码构建阶段以保留依赖与 Playwright 缓存）。合成镜像引用同次构建的前后端 digest。`vX.Y.Z` Tag 通过同一组版本、更新日志和主分支门禁后，推送 `:vX.Y.Z` 与 `:<sha>`；`main` 构建继续更新 `:latest`。
   - 在 `AGENTS.md` 新增强制协作规则：每次合入重大功能或发版前必须同步更新全仓默认兜底版本、前端关于页更新日志与 `CHANGELOG.md`。未传环境变量时显示版本基线；注入后显示实际构建提交。

## 替代与沿用关系

- **取代**：[ADR-0049](0049-desktop-reuses-hosted-web-and-separates-release.md) 与 [ADR-0051](0051-mobile-cross-platform-ink-mist-and-unsigned-ci.md) 中通过 `desktop-v*` / `mobile-v*` 分离触发双页 GitHub Release 的发布方式。
- **沿用**：[ADR-0050](0050-desktop-release-ships-unsigned-artifacts.md) 的桌面端未签名产物及 `.sha256` 校验策略、[ADR-0051](0051-mobile-cross-platform-ink-mist-and-unsigned-ci.md) 的 Android 三态签名与 iOS 侧载方案、[ADR-0053](0053-desktop-standalone-ink-mist-client.md) 的独立桌面客户端架构，以及 [ADR-0029](0029-production-default-is-all-in-one-app-plus-docker-proxy.md) 的 all-in-one 容器拓扑。
