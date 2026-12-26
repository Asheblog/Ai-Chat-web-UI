# 更新日志

## 未发布

## v2.6.1 · 2026-12-26

- **Windows 桌面端覆盖升级修复**：修复安装到非系统盘（如 D:/E: 盘）覆盖升级时的跨盘移动失败、托盘驻留进程阻断关闭及 `uninstallerIcon.ico` 占用无法写入问题；按可执行文件完整路径精准退出旧进程并保留用户数据。
- **后端凭据并发写入加固**：为 SQLite 读页凭据保存增加瞬态锁冲突重试，消除并发保存时的锁等待超时。
- **自动发布收敛**：GitHub Actions 统一发布调整为并行产出 Windows（`.exe`）与 Android（`.apk`）及各自 `.sha256` 校验文件，同步兼容客户端更新说明解析。

## v2.6.0 · 2026-12-25

- **DeepSeek 文本搜索升级**：查询和原始问题各支持最多 10,000 字符，可按站点和日期筛选，结果保留重排分数。
- **DeepSeek 图片搜索**：联网搜索可用文字找图。启用 DeepSeek 并配置搜索密钥后，还可用最近一条带图用户消息中的附件或公网图片地址找相似图，支持选区和文字限定；查询图片或地址会发送给 DeepSeek，不写入工具事件或日志。过程面板支持预览、备用链接和临时图片过期提示。
- 无需数据库迁移，沿用已有的 DeepSeek 搜索配置。

## v2.5.0 · 2026-12-23

- **feat(url-reader): 读取 YouTube 视频列表和字幕**：配置 YouTube Data API v3 后可读取频道上传和播放列表；配置 Supadata 后默认只读取原生字幕。管理员可单独允许可能计费的 AI 转写。读取结果按类型缓存到磁盘。
- **feat(url-reader): Jina Reader 云端回退**：默认关闭；开启后，符合回退条件的网页 URL 会交给 Jina 读取。管理员可在「搜索与知识库」加密保存、替换或清除服务密钥。无需数据库迁移；Python 沙箱仍不联网。

## v2.4.0 · 2026-12-15

- **feat(clients): Windows 与 Android 客户端在线检查更新**：支持自动或手动检查、查看更新说明、跳过指定版本，并从项目的 GitHub Releases 下载对应安装包。应用不会自动下载或安装更新。

## v2.3.0 · 2026-12-12

### 客户端体验

- **feat(desktop): 桌面端直接复用 Web 完整设置界面**（[ADR-0056](docs/adr/0056-desktop-reuses-web-full-settings.md)）：桌面端设置弹层改为在渲染进程内打包并复用 `packages/frontend/src/components/settings/**`，个人设置（偏好、Skills、分享管理、账号安全、关于）与管理员系统设置（概览、模型连接、模型管理、知识库、MCP / Skill 扩展、用户审批、品牌配色、日志与审计等）全部可达，并支持设置搜索与跳转后的卡片定位提醒；请求经主进程 `apiProxy` 转发（新增 `rawEnvelope` 原样信封、`responseType: binary` 二进制导出、多文件 `uploadMultipart`），渲染进程继续零明文令牌；`next/dynamic`、`next/link`、`next/navigation`、`next-themes` 由桌面 shim 提供，Tailwind 关闭 preflight 并把 12 个重名 CSS 变量在作用域内映射到 `--ws-*`，聊天界面配色与布局零改动。新增「桌面客户端」分区保留关闭到托盘、发送快捷键、完成通知、品牌色同步、新对话默认能力与多服务器管理、退出登录；移动端设置保持精简不变。

### 后端修复

- **fix(backend): 历史图片多轮回放兼容**：补齐历史用户图片在多轮对话中的重放（`edf1642`），并加固跨模型供应商的历史图片回放处理（`c5a406f`），避免切换供应商后图片上下文丢失或请求被拒。

## v2.2.1 · 2026-12-10

### 客户端体验增强

- **feat(mobile): 移动端支持自由选择并复制指定文字内容**：解除消息气泡外层长按拦截，长按正文即可选择任意片段复制；新增跨段落与 iOS / Android 分平台适配的文字选择弹窗 `TextSelectionModal`（Android 交由系统 ActionMode 接管选区，iOS 应用内接管并区分「复制选中内容 / 复制全文」），并支持保留原文空白与换行，复制代码块不再丢失缩进与换行。
- **feat(desktop): 桌面端支持关闭窗口后最小化到任务栏 / 系统托盘**：新增设置项「关闭窗口时最小化到托盘」并默认开启（可在设置页切换）；点击托盘图标可快速唤醒主窗口，后台流式生成不中断（macOS 左键唤回主窗口、右键弹出菜单），右键托盘菜单「退出」可彻底关闭应用；补齐 Windows `icon.ico` 托盘资源打包，平台不支持托盘时自动退回真正的窗口关闭。

## v2.2.0 · 2026-12-02

### 核心功能与客户端重构

- **feat(desktop): 桌面客户端重构为独立 Ink & Mist 原生应用**（[ADR-0053](docs/adr/0053-desktop-standalone-ink-mist-client.md)，替代 ADR-0049）：将 `packages/desktop` 从远程 `WebContentsView` 站点外壳升级为基于 React 18 + Vite + TypeScript 的本地原生应用，后续并补齐全宽对话布局、紧凑 4 页签设置弹窗与多窗口响应式适配；复用 `@aichat/shared` 契约，主进程通过 `session.fromPartition('desktop-api').fetch` 提供无 CORS API / SSE 与 `aichat-media://` 媒体代理（支持 `ENABLE_CORS=false` 自部署与重定向同源 Bearer 护栏），使用 `safeStorage` 按服务器档案加密保存令牌并支持多服务器管理与旧版 `server.json` 一次性迁移。
- **feat(mobile): 移动端升级为 Android + iOS 跨平台 Ink & Mist 客户端**（[ADR-0051](docs/adr/0051-mobile-cross-platform-ink-mist-and-unsigned-ci.md)）：沿用 Expo SDK 56 + React Native 0.85 对齐浅色雾纸/深色墨绿主题、服务器品牌与品牌色同步、默认思维链折叠偏好、HTTP/HTTPS 协议选择器、原生软键盘避让与 Markdown 表格横向手势轴向锁，并开放无证书 iOS 侧载 `.ipa` 与三态签名 Android APK。
- **feat: 新增扩展安装工具 `install_extension` 与 MCP 运行层**（[ADR-0015](docs/adr/0015-local-package-mcp-runs-through-sandboxed-gateway.md)、[ADR-0017](docs/adr/0017-system-mcp-installations-are-templates-by-default.md)、[ADR-0037](docs/adr/0037-mcp-runtime-client-and-container-gateway.md)、[ADR-0038](docs/adr/0038-extension-install-is-a-model-tool.md)）：模型可根据对话中的 GitHub 链接自动识别远程 MCP、本地包 MCP 或 Skill，并握手 `tools/list` 验证工具清单；自实现 JSON-RPC 2.0 + Streamable HTTP / HTTP+SSE / stdio 三种传输，本地包 MCP 在 `docker run -i` 受限容器运行（`cap-drop`、`no-new-privileges` 与资源限额）；修复聊天响应未向工具注册表传递 `mcpService` 的漏洞，新增系统设置键 `extension_install_tool_enable` 与网关环境变量 `MCP_GATEWAY_*`。
- **feat: 供应商接入协议合并 + Anthropic Messages 支持**：设置页「供应商与连接」将原 OpenAI / OpenAI Responses 合并为单一 OpenAI 卡片（卡内可选 Chat Completions 或 Responses，落库仍为 `openai` / `openai_responses`，无需数据迁移），新增 Anthropic 供应商卡片（`x-api-key` + `anthropic-version: 2023-06-01`），后端聊天流式、非流式、工具编排、标题摘要、上下文压缩、Battle 与 OpenAI 兼容 API 共用统一协议转换链路；修复 OpenAI Responses 会话追问因历史助手纯文本未用 `output_text` 返回 400 的问题。
- **feat: Agent 独立运行生命周期与单模型多问题 Battle**：聊天流式 Agent 运行与 HTTP SSE 断连解耦，断连后服务端独立完成并在重连后继续跟进（[ADR-0052](docs/adr/0052-chat-run-lifetime-is-independent-of-sse.md)）；**BREAKING**: 模型大乱斗入口改为双模式选择（`多模型大乱斗` / `单模型多问题大乱斗`），`/battle/stream` 入参须显式传递 `mode`，支持批量题目、每题独立 `runsPerQuestion/passK`（最多 3）及稳定性统计（`stabilityScore`/`questionStats`）。
- **BREAKING: 「对话与上下文」设置改由账号持有与提示词分层装配**（[ADR-0039](docs/adr/0039-personal-prompt-is-an-additive-preference-layer.md)、[ADR-0040](docs/adr/0040-conversation-context-belongs-to-the-account.md)）：「记住对话上下文」迁至 `users.contextEnabled`（`resolveContextEnabled` 统一解析「请求显式值 → 账号偏好 → `true`」），个人系统提示词改为独立 `[用户个人偏好]` 层追加在角色层之后；移除从未生效的「新对话继承上下文」开关；提示词长度上限收敛为单一事实源 `GET /api/settings/app-info` 的 `limits.system_prompt_max_length`（默认 12000）。
- **BREAKING: 移除「图片转写代理（Vision Transcription Proxy）」**：主模型不支持识图时不再转写图片为文字描述。删除 `vision-proxy-service`、`vision-image-prepare`、`analyze_visual_media`、`POST /api/settings/image-transcription/probe`、`web-image-evidence.ts`、`image_transcription_*` 系统设置键、`messages.image_descriptions_json` 列、Shared `RichMessageImagePart.confidence` / `RichMessageEvidenceConfidence`、设置页「图片转写」叶子及 `IMAGE_TRANSCRIPTION_*` 环境变量；联网图片证据回归原始 URL 列表，`read_url` / `web_search` 不再额外调用识图模型。
- **BREAKING: Python 工具链路切换为受管运行环境与「配置中心」收敛**：系统设置导航由 13 个子页收敛为单一「配置中心」及页内二级分组；`python_runner` 与 Python Skill 统一改用持久化受管 venv，移除 `python_tool_command` / `python_tool_args` 旧设置及后端镜像系统 Python 科学计算包预装，支持在线配置索引、依赖安装/卸载、reconcile、Skill 卸载 dry-run 回收及「执行时报缺库自动补装」（来源标签 `manual | skill_manifest | skill_auto | python_auto`）；修复工作区 Python 工具在 `docker-socket-proxy` 下解析 `/proc/self/mountinfo` 导致的 `Permission denied` 挂载异常；「供应商与连接」高级管理改为常显列表与单行标题栏。
- **BREAKING UI: 推理与工具展示统一重构 & 字体栈收敛**（[ADR-0041](docs/adr/0041-cjk-system-font-stack.md)）：主聊天 / 分享 / Battle / Android 四端统一交错 CoT 步骤流、平铺时间轴与三段折叠过程入口（`@aichat/shared/cot-timeline-view`、`@aichat/shared/stream-message-reducer`），折叠态推理卡改为单行上下滚屏，切断工具进度写入 reasoning 通道并补全 `reasoningOffsetStart`/`End`，修复打字机游标回退与开头闪烁；**BREAKING**: 移除 `reasoning_default_expand` / `REASONING_DEFAULT_EXPAND` 设置项；移除自托管 Noto Sans SC（减少约 126KB gzip CSS 与 404 条切片），改为系统 CJK UI 字体链 + Source Sans 3 单文件 preload，将 `--font-ui` / `--font-mono` 收敛为单一事实源。
- **fix: 启动诊断适配**：启动期 bearer 连接检查与 `scripts/check-broken-connections.ts` 改为 `connections JOIN connection_groups` 查询，消除 `no such column: provider` 日志噪音。

### 全仓缓存与性能优化

- **feat(shared): 新增三端通用有界缓存工具与统一 Cache Metrics 契约**：`@aichat/shared` 新增无 DOM/Node 依赖的 `createTtlCache`（真 LRU、惰性 TTL 与条目上限保护）与 `createInFlightDeduper`，扩展并归一化 `UsageStats` 的 `prompt_cache_hit_tokens`、`prompt_cache_miss_tokens`、`cached_tokens`、`cache_read_input_tokens`、`cache_creation_input_tokens` 字段。
- **feat(llm): 开启 Anthropic & OpenAI Responses 显式 Prompt Caching 并打通全厂商命中观测**：`[参考文档]` 与 `[当前时间: ...]` 改为通过 `appendUserContent` 追加到末条 user 消息末尾并兼容剥离 `{localTime}`，避免多轮对话首条消息前缀分叉；为官方 OpenAI / Responses 自动设置会话级 `prompt_cache_key` 并透传 `prompt_cache_retention` / `previous_response_id`；Anthropic 非空 `system`、末个 `tool` 与稳定前缀消息自动附加 `cache_control: { type: 'ephemeral' }`（单请求 `<= 4` 断点，跳过 `thinking`/空块）；技能工具表确定性排序、收尾无工具轮保留 `tools` 并设 `tool_choice: 'none'`、修复 `tool-loop-context-guard` 未检查 `preserved.has(msg)` 覆写受保护推理块的 Bug；打通 DeepSeek / OpenAI / Anthropic / Gemini 缓存命中解析、Agent 多轮累加、Battle、DB `UsageMetric` 落库与 `/usage` 路由透出。
- **perf(backend): HTTP 压缩、静态资源缓存、服务缓存一致性、磁盘清理与 SQLite 调优**：注册 `hono/compress`（显式排除 `text/event-stream`），`/chat-images/*` 修复响应后头写入（`profiles/` `public`、其余 UUID 不可变路径 `private, max-age=604800, immutable`）并支持 `If-Modified-Since` 304 协商，SSE 补充 `X-Accel-Buffering: no`；`SettingsService` 全部缓存失效移至 `Promise.all(updates)` 成功后执行并补全 `site_base_url` / TaskTrace / 上下文上限 / MCP 全局开关联动失效；`McpService` 刷新工具事务内清理旧 `toolSetRevision` 并消除 N+1；`ModelCatalogService` / `SkillStore` / `EmbeddingService` / `ContextWindowService` / `TokenizerService` / `url-reader` 接入有界 LRU 与并发去重，按 `contentHash + 模型` 复用文档向量；`SessionService` 删除/清空会话联动清理磁盘附件与生成图，`TaskTrace` 与日志后台调度绑定 `.unref()`，`pendingStreamCancels` 改为有界 TTL Map；非 WSL WAL 模式下启用 SQLite `PRAGMA synchronous=NORMAL / cache_size=-16384 / temp_store=MEMORY / mmap_size=134217728`，为 `ModelCatalog` 新增 `@@index([modelId])`。
- **perf(clients): 四端请求去重、Markdown 渲染缓存与弱网自愈**：Web 端移除 Worker 首包静态 KaTeX（仅命中公式按需加载并本地打包样式字体），软等待 15s/30s 与指数冷却自愈，新增 200 条 HTML LRU 缓存、`React.cache()` 包装服务端分享查询、8 会话水合 LRU、`messageImageCache` 40 条上限及 `deleteSession` 精准清理；Desktop 端新增 30s 只读 API TTL 缓存、`aichat-media://` 条件头 304 复用及 `saveRemoteFile` 流式限体积落盘；Mobile 端为高频接口接入 `createTtlCache` + `createInFlightDeduper` 并对深链去重集设 100 条上界。

### 安全与认证升级

- **feat(auth): 双令牌认证与服务端设备会话（`AuthSession`）**（[ADR-0054](docs/adr/0054-dual-token-auth-and-device-sessions.md)）：登录切换为 1 小时短寿命 Access JWT + 48 字节高熵不透明 Refresh Token（Web 14 天 HttpOnly Cookie、Desktop/Mobile 90 天本地加密存储），`POST /api/auth/refresh` 支持原子轮换、60 秒并发宽限与超窗重放吊销；新增活跃设备管理接口（`GET /api/auth/sessions`、`DELETE /api/auth/sessions/:id`、`POST /api/auth/sessions/revoke-others`），登出撤销当前会话、改密/管理员禁用或重置密码撤销相关设备会话，同时保留旧不含 `sid` Cookie JWT 的滑动续期过渡兼容（新增 `COOKIE_SECURE` 显式覆盖与结构化 `AuthErrorCode`）。
- **security(clients & api): 跨账号缓存隔离与敏感路由防护**：Web 端彻底移除并挂载清除 `localStorage['auth_saved']` 明文密码，不再持久化 `actorState`，通过零依赖 `account-reset` 在登出/401/切换账号时全量清理各 store 与浏览器存储，为 `snapshot-store` 绑定 `actorKey` 与配额淘汰；Desktop 端登出/切站清空 `desktop-api` 与 `defaultSession` 缓存并以账号/令牌作用域隔离 `aichat-media://`；Mobile 端为图片预览与下载补齐同源 Bearer 鉴权并定期清理过期 `Paths.cache` 临时文件；后端 `/api/auth/*`、`/api/secrets/*`、`/api/connections/export`、`/api/settings/system` 统一响应 `Cache-Control: private, no-store`，前端 `/api/health` 响应 `Cache-Control: no-store`。
- **security(deps): 全仓依赖安全升级**：按 lockfile 审计完成升级与传递依赖 `pnpm.overrides` 治理，消除全部 critical 告警：`next` 14.2.5 → 15.5.29、`vitest` 1.6 → 4.1、`vite` 7、`zod` 3 → 4、`@hono/zod-validator` 0.4 → 0.9、`adm-zip` 0.5 → 0.6.1、`sharp` 0.34 → 0.35.5、`uuid` 9 → 11、`katex` 0.16 → 0.19、`@hono/node-server` 1 → 2.1，并移除过期 `package-lock.json`。

### 统一发布与版本同步

- **build(release): 桌面与移动端合并为单一 GitHub Release 页面发布**（[ADR-0055](docs/adr/0055-unified-release-and-version-sync.md)）：新建 `.github/workflows/release.yml` 替代分离的 `desktop-release.yml` 与 `mobile-release.yml`，统一由 `vX.Y.Z` Tag 在 `main` 触发；`validate` job 强制校验全仓 9 处版本号一致与 `CHANGELOG.md` 对应章节非空，随后并行产出 Windows x64 `.exe`、macOS arm64 `.dmg`、Android `.apk`、iOS 未签名 `.ipa` 及各自 `.sha256`，合并上传至同一 Release 页面。
- **BREAKING(signing): 保留桌面无签名与 Android 三态签名分发策略**（[ADR-0050](docs/adr/0050-desktop-release-ships-unsigned-artifacts.md)、[ADR-0051](docs/adr/0051-mobile-cross-platform-ink-mist-and-unsigned-ci.md)）：桌面端产物继续不签名（`CSC_IDENTITY_AUTO_DISCOVERY=false`，Windows SmartScreen 需「更多信息 → 仍要运行」，macOS 需在「系统设置 → 隐私与安全性」放行并用 `.sha256` 校验）；Android 维持四项 Secrets 三态签名，iOS 保持未签名侧载 `.ipa`。
- **feat(version): 全仓版本号单一事实源与 Docker 构建自动注入**：全仓包版本与 `packages/mobile/app.json` 统一对齐至 `2.2.0`（Android `versionCode: 8`、iOS `buildNumber: "8"`）；后端版本收敛至 `packages/backend/src/constants/version.ts`（`APP_SEMVER`、`resolveAppVersion`），前端关于页与 `/api/health` 收敛至 `packages/frontend/src/lib/app-meta.ts`（`APP_RELEASE_VERSION`、`APP_UPDATE_NOTES`）；`.github/workflows/docker-images.yml` 自动提取提交版本/时间/短 SHA 注入前后端镜像并为 `vX.Y.Z` Tag 发布同版本镜像（不覆盖 `main` 的 `:latest`）；生产默认 Docker 拓扑保持 all-in-one（`ghcr.io/asheblog/aichat`，独立 `docker-compose.split.yml` 与 `docs/deploy/1panel-compose.example.yml`），修复 `packages/frontend/Dockerfile` `public` 拷贝路径、排除 `ai-reference`、`supervisord.conf` 为前端设置 `NODE_OPTIONS="--max-old-space-size=256"`，并在 CI 显式校验 `@aichat/shared` dist 产物。

### 升级与数据库迁移指引

- **Docker 部署（推荐）**：直接执行 `docker compose pull && docker compose up -d`，后端启动脚本 `start-backend.sh` 会自动执行 `prisma migrate deploy` 应用本周期全部数据库迁移；若曾手工部署旧环境变量，请从 `.env` 删除已废弃的 `IMAGE_TRANSCRIPTION_*`（5 个变量）与 `REASONING_DEFAULT_EXPAND`。
- **源码部署（需依次执行 Prisma 迁移与客户端生成）**：
  - 核心新增/变更迁移包括：`20260304120000_add_battle_mode_and_questions`（大乱斗双模式字段）、`20261113000000_user_context_enabled`（`users.contextEnabled`，老账号默认 `true`）、`20261113120000_remove_image_transcription`（删除 `messages.image_descriptions_json` 与 `image_transcription_*` 设置键）、`20261202000000_auth_sessions`（新增 `auth_sessions` 设备会话表）、`20261202120000_add_model_catalog_model_id_index`（新增 `ModelCatalog.modelId` 索引）。
  - 执行命令：
    ```bash
    pnpm --filter @aichat/backend db:deploy
    pnpm --filter @aichat/backend db:generate
    ```
    （或等效运行 `pnpm --filter @aichat/backend prisma migrate deploy && pnpm --filter @aichat/backend prisma generate`）。
- **SQLite `DATABASE_URL` 路径核对**：Prisma 相对路径 `file:./...` 以 `packages/backend/prisma/schema.prisma` 为基准，应统一配置为 `file:./data/app.db`（而非 `file:./prisma/data/app.db`）；若存在误生成的 `packages/backend/prisma/prisma/` 目录请先核对数据后再清理。
- **客户端与历史凭证迁移说明**：
  - Web 旧 Cookie Bearer 令牌在原 `exp` 到期前仍可用，到期后重新登录即可建立 `AuthSession` 设备会话；
  - 桌面端首次启动将自动把旧 `server.json` 迁入 `server-profiles.json`，需重新登录以向 `safeStorage` 写入加密令牌；
  - 旧个人设置/系统设置已废弃字段（`image_transcription_*`、`reasoning_default_expand`、`python_tool_command`、`python_tool_args`）会被接口忽略或占位回退，不影响现有对话与数据。

## v1.9.0 · 2026-02-19

- BREAKING: 移除 URL Reader 开关配置（`enableUrlReader` 等），聊天与工具调用统一按新编排链路执行；迁移策略为无迁移、直接替换。
- Battle 对战支持“题目图片 + 期望答案图片”全链路能力：后端入库与执行器、前端流程与分享页、共享契约同步升级（含未推送提交 `453ec7c`）。
- Tool Orchestrator 重构为独立模块，并增强最大迭代控制：`maxIterations <= 0` 视为无限迭代，达到上限时抛出明确错误，Chat/Battle 行为保持一致。
- 错误处理增强：工具编排异常与 API 错误解析器补充结构化处理路径，并新增对应测试用例。
- 运行环境更新：后端 Docker 镜像增加 PuLP 线性规划依赖。
- 升级指引：执行 `pnpm --filter backend prisma migrate deploy` 应用 `20260218110000_add_battle_run_images`（新增 `battle_runs.promptImagesJson` 与 `battle_runs.expectedAnswerImagesJson`），随后执行 `pnpm --filter backend prisma generate`；Docker 部署请重建后端镜像。

## v1.3.8 · 2025-11-05

- 注册审批系统：移除环境变量 `APP_MODE`，改用 `DEFAULT_REGISTRATION_ENABLED` 控制注册开关；后端新增待审批/禁用状态与审批接口，首位注册用户自动成为管理员，其余用户需经审批；前端注册流程与用户管理页同步支持新的审批状态。
- 设置中心重构：重织设置导航、卡片布局与徽标标签，统一间距与图标语义，改进动画与响应式体验，整合系统/个人设置分组以提升可用性。
- 推理展开控制：为消息气泡引入系统级「默认展开推理」开关，支持在后台将 OpenAI Reasoning Effort 设置为 `unset` 以清除覆盖值；推理渲染会随配置更新保持同步。
- 欢迎页品牌文案：欢迎页页脚免责声明支持自定义品牌名称，当未配置时回退为 `AIChat`。
- 升级指引：执行 `pnpm --filter backend prisma migrate deploy` 应用用户审批相关迁移，并运行 `pnpm --filter backend prisma generate` 更新客户端。

## v1.3.7 · 2025-11-04

- 用户模型偏好持久化：新增数据库字段与API，同步匿名与登录会话的模型选择，并在前端默认选择器中自动记忆个人偏好。
- 弹窗无障碍增强：聊天界面、设置面板与欢迎页弹窗补充隐藏标题，为屏幕阅读器提供准确的语义提示。
- Markdown 处理稳健性：worker 渲染失败时返回空结果并在开发环境发出警告，避免未捕获拒绝导致界面异常。
- 数据库迁移：执行 `pnpm --filter backend prisma migrate deploy` 同步 schema，随后运行 `pnpm --filter backend prisma generate` 更新客户端。

## v1.3.6 · 2025-11-04

- 引入动态上下文窗口：后端根据模型目录 `metaJson` 元数据、Ollama API 响应与内置映射动态解析上下文长度，前端新增开关允许禁用上下文扩展；移除环境变量 `DEFAULT_CONTEXT_TOKEN_LIMIT`，请确保所有模型配置具备正确的上下文信息。
- 上下文与调用管控增强：聊天接口与统计模块会记录实时上下文使用情况，系统设置支持缓存上下文限制并校验 OpenAI Base URL，防止配置错误。
- Markdown 渲染性能优化：前端拆分消息元数据与渲染缓存，引入 worker 管道统一 Markdown 处理，新增虚拟滚动以提升长会话渲染性能，并优化代码块样式与推理内容展示。
- 依赖与类型更新：为虚拟滚动与 Markdown 渲染补充必要依赖，调整聊天存储结构与组件以适配渐进式渲染路径。

## v1.3.5 · 2025-10-31

- BREAKING: 移除个人连接功能，所有模型连接统一由系统管理员维护。升级后请在「系统设置 → 模型管理」中重新录入所需连接，旧个人连接即使保留在库中也不会再加载。
- 新增匿名访客模式：后端为未登录访客分配匿名会话与 Cookie，支持自定义保留天数（0-15 天）并在新消息写入时自动清理过期匿名会话与附件。
- 引入调用额度体系：系统设置可分别配置匿名访客与注册用户的每日额度，后端通过 `usage_quota` 表追踪用量并在超额时阻止请求。
- 聊天消息支持图片上传，本地保存在 `storage/chat-images` 并通过 `message_attachments` 表持久化；系统设置新增图片访问域名与保留天数选项，前端发送失败会自动回滚已选图片。
- 模型目录改为数据库缓存，新增后台自动刷新、连接变更触发与管理员手动刷新能力，降低外部 API 请求频率。
- API 与前端增强：聊天/开放兼容接口增加全链路流量日志；前端 API 客户端新增 `suppressAuthRedirect` 选项；主页取消强制登录跳转，未登录访问时仍可加载页面。
- 升级指引：运行 `pnpm --filter backend prisma migrate deploy` 应用数据库迁移（含 `message_attachments`、`usage_quota`），随后执行 `pnpm --filter backend prisma generate` 并重启服务；若需启用匿名访客，请在系统设置中开启注册及相关配额。

## v1.3.4 · 2025-10-29

- [7e5f232](https://github.com/your-username/aichat/commit/7e5f23226c05d0242d7cb20671e76b5190a01e1f) 调整聊天输入区布局、按钮悬停态与移动端安全区内边距，统一多端视觉体验。
- [7bb98a3](https://github.com/your-username/aichat/commit/7bb98a3f49d4c9a4e87034158293dfcf47ada8e8) 侧边栏改用语义化颜色令牌，确保亮暗主题下的层级与可读性一致。
- [805d132](https://github.com/your-username/aichat/commit/805d13272f80d09d0313840981cfb0d04ae99ae2) 将静态图片全面替换为Next.js `Image`，补足中文alt文本并收敛多处依赖数组，减少无效渲染。
- [e61d494](https://github.com/your-username/aichat/commit/e61d4945080ff506470caa6ca9df7df29fa01f92) 登录/注册页面抽离复用的`AuthFormLayout`，移除冗余Shell组件，降低表单布局重复代码。
