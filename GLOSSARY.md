# AIChat — 领域词汇表

## 消息与对话

- **Message（消息）**：对话中的一条发言，由 Meta（元数据）和 Body（内容体）组成
- **MessageMeta**：消息的元数据，不含内容。包含角色（user/assistant/compressedGroup）、推理状态、时间戳、token 速度
- **MessageBody**：消息的内容体，包含正文、推理文本、工具事件、生成图片、工作区附件等
- **Stable Key**：消息的稳定标识符，用于去重、持久化和缓存键
- **Markdown Render Snapshot（格式渲染快照）**：Worker 按消息身份、正文版本和来源正文生成 HTML；每条消息最多一个进行中任务与一个最新待处理快照。流式同源追加期间可沿用最近 HTML 并显示未渲染尾段；编辑、版本回退、身份变化必须失效。Worker 不可用时保留完整纯文本，不在主线程同步解析长文。同一快照失败后按客户端给出的重试间隔（默认 10 秒）最多恢复重试两次，成功后清零；Worker 迟到 ready 时立即重置重试预算并重新渲染已降级快照；身份/正文替换和卸载清理恢复计时器，避免迟到结果覆盖新内容。
- **Markdown Worker Lifecycle（格式渲染服务生命周期）**：客户端等待 ready 握手（默认 15 秒，`effectiveType` 为 2g/3g 或下行低于 1.5Mbps 时 30 秒）；软超时只结算等待中的任务并降级纯文本，不终止 Worker，迟到的 ready 会广播给订阅者自愈；Worker 60 秒（弱网 120 秒）仍未 ready 才回收。单任务截止 15 秒，连续两次超时才重启 Worker。失败后按 10s→20s→40s→60s 指数冷却，不永久停用；`online` 事件、ready 握手和成功渲染都会清零预算。Worker 首包不包含 KaTeX，仅在正文命中公式时按需加载；KaTeX 样式与字体随应用本地打包，不依赖第三方 CDN。shutdown 清理任务和计时器并重置本地预算，重新加载可重新建立服务。

## 设置与数据策略

- **Answer Variant（回答版本）**：同一用户消息下每次生成的独立回答；全部版本及其历史用量保留，不按数量自动裁剪，版本索引仅排序。
- **Retention Days（保留天数）**：图片附件、匿名会话和乱斗记录的 0 表示永久保留；正数按时间清理，当前活跃匿名会话始终排除。任务追踪和系统日志的保留天数用于自动清理，也可立即清理。
- **Ordered Search Engines（有序搜索引擎）**：web_search_enabled_engines 同时表达启用集合和优先顺序；至少一个引擎，空值回落 Tavily。双语行为仅由 off / conditional / always 模式表达。
- **Automatic Output Limit（自动生成上限）**：全局值 0 表示按模型能力与协议解析；优先模型人工上限，其次已知模型表、显式系统上限，最后协议自动值，解析到的上限受剩余上下文约束。无已知上限时 OpenAI 系省略 max_tokens，Anthropic 使用保守 4096 并按剩余上下文收敛。
- **Model Override Domains（模型覆写域）**：能力、生成参数、访问策略分别保存与重置；能力覆写优先于供应商声明，声明优先于模型名启发，最后回落连接默认。manualOverride 只汇总是否存在人工覆写；访问或参数覆写不冻结能力刷新。
- **Connection Authentication（连接认证）**：bearer 使用连接凭据，none 不附认证，system_oauth 复用部署级 SYSTEM_OAUTH_TOKEN 并显示其配置状态。旧 session 认证标记为待重新配置，目录刷新跳过、聊天请求报错；旧值不会作为 API Key 发送。连接 external/local 类型退出产品与 API 语义，底层列仅为既有存储结构保留。

## 对话上下文与提示词

- **Conversation Context Toggle（会话上下文开关）**：账号级设置 `users.contextEnabled`，控制**当前会话**的历史消息是否随请求发送；不改变消息入库，也不跨会话（跨会话长期记忆由 `app-info.features.long_term_memory` 单独表达，当前为 false）。服务端解析顺序固定为「请求显式值 → 账号偏好 → true」，收敛在 `resolveContextEnabled`，压缩门与请求构建共用同一结果；Battle 恒定关闭
- **Prompt Role Layer（角色层提示词）**：定义这段对话的身份与职责，三选一互斥：会话自定义 > 全局 `chat_system_prompt` > 内置默认
- **Prompt Preference Layer（偏好层提示词）**：用户的 `users.personalPrompt`，以 `[用户个人偏好]` 前缀作为独立 system 消息追加在角色层之后；不被角色层替代，也不替代角色层（见 ADR-0039）
- **Prompt Length Limit（提示词长度上限）**：由后端 `MAX_SYSTEM_PROMPT_LENGTH` 决定（默认 12000，环境变量可覆盖，硬顶 100000），经 `GET /api/settings/app-info` 的 `limits.system_prompt_max_length` 暴露；前端计数器与 `maxLength` 必须读同一个值，不得写死

## 文件上传

- **Drag Upload Surface（拖拽上传面）**：用户将本地文件拖入聊天输入区域时触发上传意图的交互区域；它只表达上传意图，具体归类由文件类型与当前能力决定
- **Image Attachment（图片附件）**：用户随消息上传、供视觉模型直接理解的图片材料
- **Workspace File（工作区文件）**：会话中的用户上传文件，作为工具可读取的工作材料；不同于图片附件和 RAG/知识库文档
- **Workspace File State（工作区文件状态）**：工作区文件在上传流程中的用户可见状态，用于区分上传中、可使用和失败
- **Recommended Analysis Type（推荐直接分析类型）**：产品明确提示可优先用于对话分析的常见文件类型（图片、PDF、Word、Excel、CSV、TXT/Markdown、JSON、代码文件等）；它不是上传白名单，不排除其他 Workspace File 的上传
- **Workspace Docker Run Slot（工作区 Docker 运行槽）**：进程内限制同时运行的 workspace Docker 容器数量的配额单位；聊天、Battle 与 Skill 沙箱共用同一池，超额请求排队等待
- **Orphan Workspace Container（孤儿工作区容器）**：执行超时或进程中断后仍留在宿主上、继续占用资源的 workspace 沙箱容器；系统须按命名前缀主动回收

## 思考与推理

- **Reasoning（推理/思考）**：模型在生成最终回答之前的内部思考过程，以文本形式暴露给用户；推理通道不含工具进度文案
- **CoT（Chain of Thought，思维链）**：模型返回的推理文本或摘要；与工具执行日志分别呈现，不将工具进度或执行器反馈伪装为模型推理。Android 保留既有交错展示。
- **Reasoning Offset**：工具调用在推理文本中的字符偏移位置；用于将工具事件插入对应推理段落之间，形成步骤流（Start/End 由后端与流式层写入）
- **Reasoning Text**：推理的文本内容，流式传输；展示前可对历史污染行做剥离，但 offset 切片始终基于原始文本
- **Process Workspace（本轮工作区）**：与一条助手回答关联的过程、来源和产物视图。答案保持主位，摘要入口打开工作区并统一展示当前运行状态；消息头显示耗时或发送时间，以及可用的生成速度，已有助手消息时不再叠加正文等待动画。工具按已知父子关系展示，模型返回的推理文本单独按需查看。聊天、分享与 Battle 共用展示，命令能力按运行和只读边界隔离。
- **Cot Timeline（过程入口）**：位于聊天回答正文上方、打开本轮工作区的摘要，保留真实状态、耗时及当前活动；消息级展开偏好独立记忆。移动端另有本机默认展示偏好，单条回复的手动选择优先。工作区内每段推理以不超过 30 个 Unicode 码点的本地内容提炼作标题，点击展开原文。
- **Call Ledger（调用台账）**：当前消息全部已知操作记录的可搜索、可筛选明细，不等同全局任务追踪日志。
- **Model Picker（模型选择器）**：通过单一搜索和单列模型列表选择聊天模型；每项显示模型名、供应商身份与当前选择，同名模型通过连接来源区分；不显示凭据级细节。组合模式下与思考强度共用同一入口与面板（见 Model + Reasoning Control）。

## 工具调用

- **Tool Event（工具事件）**：工具执行过程中的一条生命周期更新。相同记录 id 的更新合并为一个操作；不同 id 即使共用 callId 也保留独立记录。
- **Tool Operation（工具操作）**：以事件 id 为身份的逻辑记录，分别描述执行结果、恢复证据和父子归属。父关系只在 parentCallId 唯一匹配父调用时建立；孤儿和歧义记录单列。
- **Tool Log Coverage（工具日志覆盖）**：实时追踪、持久化记录、当前视图投影各自的完整性，独立为完整、部分或未知。字段裁剪与记录丢失分开计量，旧数据缺证据时保持未知。
- **Stop Tools（停止工具并继续作答）**：让当前在途工具自然结束，停止后续工具派发，然后仅请求一次无工具最终回答；不等同整轮取消，取消优先。
- **Run Result（本轮收尾结果）**：记录停止或预算收尾的原因，以及是否确实生成最终回答。未生成时保留已有正文并明确提示，不制造模型答案。
- **Tool Call Source**：工具来源 — builtin（内置）、plugin（插件）、MCP、workspace（工作区）、system
- **Tool Call Phase**：工具调用阶段 — arguments_streaming → pending_approval → executing → result/error/rejected/aborted
- **Tool Timeline（工具时间轴）**：消息工具记录的时间序列；Web 在工作区按父子关系和异常分组，Android 保留 offset 交错展示。
- **Tool Node（工具节点）**：可下钻查看参数、结果、状态和恢复证据的一个操作。
- **Tool Group（工具合并组）**：用于呈现相关操作的展示分组，不改变记录身份，也不凭相同工具名称推定父子或重试关系。
- **History List Tool Event Projection（历史列表工具事件投影）**：`GET .../messages` 分页列表对 Tool Event 的只读投影——去掉 `hits[]` 与大体量 `details`，保留 CoT 折叠/分组所需字段（含 `hitsCount`）；列表路径以 `history-list` 模式解析 `toolLogsJson`（不物化 hits）；单条 progress/by-client 读路径保持完整事件
- **Session Usage Lightweight Read（会话用量轻读）**：切会话不再请求重型 `/usage`（含 Tokenizer）；侧栏用量来自 `/sessions/usage` 缓存；`/usage` 默认仅 SQL aggregate totals + last_round，`includeContext=1` 才计算 context token

## 流式协议

- **Prompt Cache Usage（提示词缓存用量）**：`prompt_cache_hit_tokens` 和 `prompt_cache_miss_tokens` 分别统计已知的命中与未命中输入。Agent 网页搜索与 Battle 工具循环累计各模型调用的缓存用量；最终 `prompt_tokens`、`completion_tokens` 和上下文余量仍反映末轮，不能用末轮 `prompt_tokens` 计算整次工具运行的缓存命中率。
- **Agent Run（Agent 运行）**：独立于 HTTP SSE 连接的生成任务；显式取消会中止运行，连接断开只停止向该客户端推送。研究计划审批仍随原 SSE 流失效。
- **Stream Chunk（流式块）**：服务端 execution SSE 与 legacy 事件经统一归一化后的客户端产物，web / mobile 共用 `@aichat/shared/chat-stream-contract` 类型定义
- **Stream Normalizer（流式归一化器）**：`@aichat/shared/chat-stream-parser`，将 SSE 帧与事件归一化为 Stream Chunk 的单一实现，web 与 mobile 不得各自维护解析副本
- **Tool Event Normalizer（工具事件归一化器）**：`@aichat/shared/tool-events`，ToolEvent 状态推断、合并、排序与中文摘要的单一实现，battle 与 chat 共用
- **Stream Message Reducer（流式消息归约器）**：`@aichat/shared/stream-message-reducer`，将 Stream Chunk 增量合并为消息 content / reasoning / ToolEvent 的单一实现，web 与 mobile 的流式状态更新只允许在此处维护归约规则
- **Battle Stream Event（乱斗流事件）**：Battle 专有的 `BattleStreamEvent` 协议，与 ChatStreamChunk 不同，battle 私有 SSE 循环不并入 chat 解析器

## 搜索

- **YouTube Reader（YouTube 专用读页）**：使用 YouTube Data API 读取频道上传、播放列表与视频元数据；使用 Supadata 读取字幕。默认仅原生字幕（native）；管理员可允许自动模式（auto），原生字幕不可用时可能触发付费转写。磁盘缓存不保存 API 密钥。
- **Jina Reader Fallback（Jina 云端读页回退）**：默认关闭。管理员开启后，符合回退条件而未在本地读出的网页 URL 会发送给 Jina；公开配额不要求密钥。读页共用同一总预算，Python 运行器不参与。
- **DeepSeek Search（DeepSeek 联网搜索）**：使用独立搜索凭据的搜索引擎，支持网页搜索、以文搜图和以图搜图。网页搜索可提供摘要与可选正文；正文属于受证据预算约束的网页证据，已有有效正文时可复用。
- **Reverse Image Search（以图搜图）**：用最近一条带图用户消息中的指定附件或公网图片地址查找相似图；可选区域裁剪和文字限定。此工具仅在 DeepSeek 已启用且有搜索凭据时可用。查询图或图片地址发送给 DeepSeek，不写入工具事件和日志；结果中的临时图片链接有效期为 7 天。
- **DeepSeek Fetch Fallback（付费读页回退）**：默认关闭的第三方网页读取能力，仅在管理员显式开启、有搜索凭据且本地网页读取失败时使用。图片和文档资源仍使用各自的读取路径。一次读页的本地尝试与 Fetch 共用总超时预算；调用方取消或预算耗尽后停止后续尝试。
- **Search Credential（搜索凭据）**：由管理员配置、专用于联网搜索与可选读页回退的系统凭据，与聊天模型连接凭据相互独立；以加密方式保存，仅返回是否已配置。

- **Web Search（联网搜索）**：通过外部搜索引擎（tavily、brave、exa、metaso、deepseek）检索网页；在各引擎能力范围内默认请求/解析结果配图（Tavily `include_images`、Exa `contents.extras.imageLinks`、Brave `thumbnail`、Metaso `imageUrl`/`thumbnail`）；支持可选 `scope`（含 `image`）：Metaso 走图片域、Brave 调用独立图片搜索 API；Tavily 在 `scope=image` 时开启 `include_image_descriptions` 并把响应顶层 `images`（query 相关图）合成为图片 hit；Exa 在 `scope=image` 时加大 `imageLinks` 并把页面代表图/页内图展平成图片 hit；`scope=image` 时跳过自动读正文，hit 配图按原始 URL 随工具结果回传模型；CoT/工具卡对 `scope=image` 展示为「图片检索」并标注「范围: 图片」
- **Provider Conformance（引擎接口对齐）**：五个引擎的适配层按各自官方文档构造请求、映射响应。Tavily 用 Bearer 鉴权，支持 `include_raw_content`（markdown 正文）、`chunks_per_source`、`published_date`；Brave 关闭 `text_decorations`、启用 `extra_snippets`，图片结果取 `properties.url` 作原图；Metaso 只发送搜索接口字段，项目 `paper` 映射官方 `scholar`，`includeRawContent` 仅网页范围生效；Exa 支持 `contents.text` 与 `contents.summary`；DeepSeek 支持 `ori_question` 并映射 `date`/`site_name`/`authority`。统一范围词汇为 `@aichat/shared/web-search-contract` 的 `WEB_SEARCH_SCOPE_IDS`。域名白名单优先用引擎原生参数，Brave 用 `site:` 操作符，Metaso 在适配层本地过滤。失败只暴露状态码与 Retry-After，不回显上游响应体（可能含 API Key）。
- **Read URL（网页读取）**：抓取并解析指定 URL 的正文内容，抽取网页候选图，并在工具结果中保留原始图片 URL。默认只随正文传图片链接；用户需要视觉证据且模型和调用协议支持时，可附图片内容。
- **Optional Page Images（可选网页配图）**：网页读取工具结果中有来源的候选图片，属于该网页而非用户附件。每张视觉图片与原文标题、页面 URL 和图片 URL 一起发送；优先一张网页标记的主图，无主图时最多三张候选图。仅显式请求且模型支持图片型工具结果时随附图片内容，原图链接始终保留；读页正文和来源不因省略视觉图片而改变。
- **Auto Read（自动读取）**：搜索完成后自动收集结果网页正文，可复用搜索引擎返回的有效正文或读取网页。在 UI 中归入所属搜索合并组；对已取得正文的条目保留原图链接。显式请求并且支持图片型工具结果时，每条取得正文的结果最多附一张图，并保留来源。
- **Web Evidence Image（联网证据图）**：网页里抽取到的候选图（来源：搜索 hit 配图、图片域搜索结果与读页抽取图），以原始 URL 随工具结果回传并保留在工具卡展示；支持图片型工具结果时可一并传递图片内容，不进入 Rich Payload / 答案区；深度研究报告的正文配图由模型自行从这些 URL 中挑选并交给 `export_pdf` 内嵌
- **Evidence Stack Layout（上文下图）**：已下线。助手正文不再展示联网证据图；AI 生图与附件图仍可用侧栏并排
- **Illustrated Research Report（图文研究报告）**：深度研究最终 Markdown 可在正文嵌入证据图；`export_pdf` 可选 `images` 参数仅下载模型声明的公网图片 URL，内嵌为 `data:` URL 写入 HTML/PDF（figure/figcaption），禁止 PDF 渲染时任意外联远程图
- **Playwright-managed Chromium（托管 Chromium）**：`export_pdf` 与可选的 URL Reader 浏览器回退使用与 `playwright-core` 版本匹配的 Chromium（镜像内 `PLAYWRIGHT_BROWSERS_PATH`）；不默认依赖发行版 apt `/usr/bin/chromium`（容器中常因 CDP 不兼容而启动失败）；仅在显式配置非系统路径或 Playwright 浏览器缺失时回退系统 Chrome/Chromium
- **搜索批次**：同一轮搜索任务下发起的搜索调用集合，在工具区块内合并展示。
- **Retrieval Outcome（检索结果）**：单次联网搜索的父结果，区分有结果、部分成功、成功无命中、失败、超时和取消。可用正文、结构化结果和摘要分别标记，不把失败当作无命中。
- **Answer Outcome（答复交付结果）**：记录是否生成了用户可见的有效答复，与流是否正常结束分开。优先采用模型提供方的结构化终态；仅凭固定短提示识别的疑似拦截不归因于具体组件。
- **并行搜索**：多个搜索引擎同时查询，属于同一批次
- **语言路由**：并行数量上限先按管理员引擎顺序筛选，再按查询语言选择首批来源。默认中文路由为 Metaso、DeepSeek、Tavily、Brave、Exa；英文优先 Tavily、Brave、Exa，随后 DeepSeek、Metaso。Skill 的显式语言路由覆盖默认排序，剩余引擎按需参与补充搜索。

## 认证与登录态

- **Access Token（访问令牌）**：短寿命 JWT（默认 1 小时，由 `JWT_ACCESS_TTL_SECONDS` 控制，未设置时兼容回退 `JWT_TTL_SECONDS`），携带设备会话标识 `sid`；Web 端存放在 HttpOnly Cookie `token`（`Path=/`），桌面端与移动端分别保存在 `safeStorage` / `SecureStore` 并以 Bearer 头发送
- **Refresh Token（刷新令牌）**：48 字节高熵不透明长寿命令牌，服务端仅保存其 SHA-256 哈希；Web 端存放在 `Path=/api/auth` 的 HttpOnly Cookie `refresh_token`（默认 14 天，`AUTH_REFRESH_WEB_TTL_SECONDS`），桌面端与移动端按客户端长寿命签发（默认 90 天，`AUTH_REFRESH_CLIENT_TTL_SECONDS`）并随登录/刷新响应加密保存于本机凭据库；每次刷新原子轮换并滑动顺延，具备并发宽限窗口（默认 60 秒，`AUTH_REFRESH_GRACE_SECONDS`）与超窗重放自动吊销
- **Auth Session（认证设备会话）**：数据库 `auth_sessions` 表中的设备级登录记录（含 `clientType`、`deviceName`、`lastUsedAt`、`expiresAt`、`revokedAt`），支撑服务端真实登出、改密踢出其他设备、管理员禁用/重置密码即时失效与活跃设备列表管理（见 ADR-0054）
- **Legacy Sliding Renewal（旧令牌兼容续期）**：仅针对升级前不含 `sid` 的历史 Cookie JWT，剩余寿命不足半个 TTL 时继续通过 `Set-Cookie` 滑动重签；含 `sid` 的双令牌会话统一通过 `POST /api/auth/refresh` 刷新
- **Auth Error Code（认证结构化错误码）**：随 `ApiResponse.code` 返回的细粒度错误码（如 `AUTH_TOKEN_EXPIRED`、`AUTH_SESSION_REVOKED`、`AUTH_REFRESH_EXPIRED`、`AUTH_PASSWORD_INCORRECT`），让各端区分「静默刷新」「终端登出」与「表单业务校验失败」
- **Server-Authoritative Auth State（服务端权威登录态）**：前端只把 actor/user/quota 作为首屏占位快照持久化，`actorState` 不落盘；每次启动必调 `/auth/actor` 以服务端判定为准，访问令牌过期时先通过刷新令牌无感恢复，仅在会话终态失效时降级

## 密钥

- **Secret Vault（密钥库）**：由显式主密钥保护、加密保存用户或管理员私有凭据的系统边界；密钥值只允许写入和运行时使用，不允许对普通用户回显或跨能力继承；系统级模型连接密钥允许管理员在受控管理面导出与导入，用于环境迁移
- **System Connection Export（系统连接导出）**：管理员将系统级模型连接的供应商配置与明文 API Key 打包为可下载文件的操作；仅用于环境迁移，不属于普通列表回显
- **System Connection Import（系统连接导入）**：管理员将导出包写入目标环境系统连接的操作；按端点签名合并，对已有明文 Key 去重追加，不删除目标环境既有连接

## 模型连接身份

- **Supported Provider Protocol（受支持供应商协议）**：当前可配置和调用的模型协议，包括 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 与 Google Generative AI。设置页把 OpenAI 两种协议合并为一张「OpenAI」供应商卡，通过卡内「接口协议」选择落地为 `openai` / `openai_responses` 两个 provider 值；Anthropic 使用 Messages API（`POST /v1/messages`，`x-api-key` + `anthropic-version`）
- **Thinking Dialect（思考方言）**：OpenAI Chat Completions 连接组上是否向请求体注入厂商 `thinking` 控制参数；取值 `off` 或 `deepseek_compat`；与协议模板分离，不再用独立供应商配置面表达交错思考
- **Retired Provider Connection（已停用协议连接）**：使用 Azure OpenAI 或 Ollama 专属协议的历史连接；保留连接身份、凭据与对话关联，但不参与连接管理、模型选择、导入或上游调用

- **Connection Group（连接组）**：供应商端点的稳定配置单位，持有协议类型、Base URL、显示名、prefix 与默认能力；其主键不因 Key 增删而变化
- **Connection Display Name（连接显示名）**：连接组的人读名称，系统级连接组范围内必填且唯一；只用于展示、搜索与管理，不进入上游调用的 wire 身份
- **Connection Credential（连接凭据）**：连接组内的单条 API Key 及其启用状态与密钥引用；属于组内实现细节，不单独出现在模型选择器中
- **Selectable Model Projection（可选模型投影）**：面向聊天、模型管理与 Battle 的统一可选模型视图；同一连接组同一 rawId 只出现一行，绑定身份为连接组主键加 rawId
- **Model Wire Identity（模型线路身份）**：调用上游时使用的原始模型 ID（rawId）及可选 prefix；与连接显示名分离
_Avoid_：用最小 Key 行 ID 冒充连接组身份；用 channelName / prefixId 作为用户消歧主键；把同组多 Key 展成多条可选模型

## 视觉与品牌

- **Design Tokens（设计令牌）**：Web 端统一的结构与语义视觉变量，包括字号阶梯、控件高度、间距、圆角与默认 Ink & Mist 中性色板；由 `globals.css` / Tailwind 持有，页面不得再使用随意 `px` 字号或随意覆盖按钮高度
- **Flat App Canvas（扁平应用画布）**：主聊天、登录/注册、Settings、Battle、分享页共用 Ink & Mist 中性雾色画布，以白色表面和发丝线区分可交互分组；禁止装饰渐变与重复套卡。深色模式采用同一层级关系
- **Chat Column（对话栏）**：主聊天与分享以居中的可读正文栏承载对话；欢迎输入区比会话阅读区更窄；移动端适应可用宽度并保留边距。输入框的工具在左，当前模型和发送/停止为右侧独立动作组
- **Conversation Stream（对话流排版）**：助手消息通栏正文、无重面板；用户消息为轻量圆角淡底块（非气泡卡片）；工具/深度思考为低调折叠区，不以重阴影卡片抢阅读焦点
- **Reading Anchor（阅读锚点）**：同标签页内按会话记住的当前阅读消息（`stableKey`）；刷新后恢复到该消息顶部附近，并与侧目录高亮共用同一状态
- **Turn TOC（轮次目录）**：主聊天右侧悬浮的对话轮次导航；以用户提问摘要（及压缩组占位）为目录项，滚动时高亮当前轮，点击跳转到对应用户消息
- **Brand Theme（品牌主题）**：管理员可覆盖的品牌视觉变量子集（主色、主色前景、画布背景、表面、前景、次要前景）；未配置时使用 Ink & Mist 中性主题与青瓷信号色；不可覆盖字号、间距、圆角等结构 Token；品牌色覆盖不改变中性布局骨架
- **Brand Theme Injection（品牌主题注入）**：客户端将 Brand Theme 写入根节点 CSS 变量的过程；与 light/dark 类切换正交，暗色模式仍使用中性暗色配套默认值，仅在管理员提供覆盖值时改写对应变量

## 输入区（Composer）

- **Composer Layer（输入区分层）**：输入区由附件、编辑文字、底部操作栏三层构成；没有附件时附件行收起。已启用能力合并到底部操作栏。额度与键盘提示属于框外辅助行，不写进输入提示，也不占编辑区。
- **Composer Bottom Bar（输入区底部操作栏）**：桌面从左到右为附件、工具、已启用能力图标、模型与强度、发送/停止。手机（视口小于 768px）模型与强度入口位于顶栏正中，底栏为附件、工具、能力图标、发送/停止；768px 起沿用桌面输入区布局。桌面模型入口完整显示模型名及强度，选择面板保持既有宽度；发送与停止不与工具栏共用滚动区，手机每个入口至少 44px。
- **Composer Tools Panel（输入区工具面板）**：收纳思考、联网、深度研究、Python，以及知识库、第三方技能与 MCP、会话系统提示词、自定义请求头、任务追踪的受控面板；桌面锚定浮层，手机底部面板并分“能力 / 上下文与设置”页签。面板不持有偏好状态，能力值、可用条件与上下文动作都由调用方传入。能力勾选表示“本次会生效”（偏好开启且权限允许）；权限缺失时显示未勾选并禁用，附既有原因文案，不写回 store 偏好。
- **Sendable Content（可发送内容）**：文字、已就绪的工作区文件与图片附件三者任一存在即可发送；三者皆空时发送禁用、按 Enter 也不建会话（键盘与程序化提交共用同一守卫）。仅图片时随消息发送既有图片载荷并附回退文案“请查看这些图片”，仅文件时为“请分析工作区中的文件”。
- **Active Capability Chip（已启用能力标签）**：已开启的能力在底栏回显为只含图标的可操作按钮，保留提示及可访问名称，点击直达对应控制；按底栏实际剩余宽度显示，放不下的条目汇总为 +N 打开工具面板。支持范围设置的搜索引擎可由联网标签直达搜索范围，其余引擎打开能力页；思考标签直达思考强度设置。
- **Model + Reasoning Control（模型与强度组合入口）**：模型与思考强度共用一个按钮和一个面板，触发器同时显示模型名与当前强度；强度不是模型标识的一部分。六值按 默认 / Low / Medium / High / XHigh / Max 递增排列。最近显式选择的模型和强度供新会话与首页欢迎页继承；强度在当前浏览器持久化，显式选择默认也被记住，浏览旧会话不覆盖最近选择。已有会话继续使用各自保存的强度。默认在界面为 unset，偏好更新用 null 清除会话覆盖，聊天请求省略显式强度并沿用系统默认。深度思考开关仍独立表达开关状态。
- **Model Trigger Short Name（触发按钮短名）**：手机上触发器只显示可识别短名（省略纯字母厂商标识，仅当剩余部分带版本号时）；完整名称保留在 title、模型列表与可访问描述中，无法可靠缩短的名称原样保留并截断。
- **Visible Composer Viewport（输入区可视视口）**：手机布局跟随 visualViewport 的高度与顶部偏移；模型与工具面板使用相同可用高度和键盘避让量，列表内部滚动。
- **Upload Retry（上传重试）**：失败的工作区文件保留在输入区，并提供重试与移除；重试复用同一上传链路，不是新的上传流程。

## 设置

- **Settings Center（设置中心）**：用户管理个人设置与管理员管理系统设置的统一入口
- **Personal Settings Section（个人设置分区）**：独立个人设置页以既有 URL hash 表达资料、Skill、分享、安全分区，支持浏览器前进/后退，只挂载当前分区。设置弹窗使用独立局部导航，不改写独立页 hash；弹窗和叶子在首次访问时加载。
- **System Settings（系统设置）**：仅管理员可访问的系统级配置集合，用于管理模型、连接、能力、运行策略、治理审计和维护项
- **Settings Top-Level Group（设置顶级分组）**：系统设置以概览和六组组织：连接与模型、搜索与知识库、工具与扩展、用户与访问、数据与日志、外观与站点；原叶子 key 继续映射到对应页面。
- **Settings Page（设置页面）**：右侧内容区渲染的最小页面单位；在原十个叶子基础上新增会话默认配置，承载全局角色层提示词；生成与网络归入数据与日志，高级参数按需展开。
- **Extensions Center（工具与扩展）**：系统设置侧栏下的能力分组，包含总览（`extensions`）、MCP 服务（`extensions-mcp`）、Skill（`extensions-skills`）、内置工具（`extensions-tools`）、对话增强（`extensions-extra`）。内容区不再重复段导航；MCP 与 Skill 内部使用横向标签。扩展子页共享常驻组件，往返保留标签与未保存草稿；原 `extensions:*` 卡片标识继续定位到对应子页。MCP、Skill Runtime、Python 三个总开关仍各只有原来的控制点，总览只显示状态和入口。
- **Feature Card（功能卡）**：设置页内的白话化配置卡片（图标 + 标题 + 白话描述 + 主开关 + 常用项 + 「更多参数」折叠），默认折叠高级参数；来自 `components/settings/components/feature-card.tsx`

## 深度研究计划确认

- **Research Plan Approval（研究计划确认）**：深度研究模式执行搜索前必须先提交 `research_plan` 工具调用并等待用户确认的交互流程；用户可开始研究、调整计划（最多 2 次重审）或取消
- **Research Plan Card（研究计划卡）**：Web 端 CoT 时间轴顶部的特殊只读/可交互卡片，展示研究标题、目标、子问题与关键词、预计工具轮数和交付物；等待审批时提供操作按钮，历史/分享场景只读
- **Research Plan Approval Registry（研究计划审批注册表）**：与当前 SSE 流同生命周期的内存审批注册表，按 `sessionId + toolCallId` 登记待审批计划，由 `/chat/stream/research-plan/respond` 消费；不落库、不跨断线恢复
- **Research Plan Revision（研究计划修订轮次）**：用户提出调整后模型重新生成计划的次数；0 为初版，最多 2 轮调整，第 2 轮后只允许开始或取消
- **No-search Deep Research Fallback（无搜索深度研究降级）**：深度研究被启用但无可用搜索引擎时，先由后端合成 `research_plan` 选择卡让用户选择“基于已有知识继续 / 取消”；继续后直接生成标注未联网的报告，不进入计划确认
- **Composer Deep Research Toggle（输入框深度研究开关）**：聊天输入框与欢迎页的工具面板内独立开关，启用后在已启用能力行回显标签；开启后发送请求在 `skills.builtin` 中携带 `deep-research`；默认关闭并经 localStorage 记忆偏好；不强制联动「联网」开关；桌面与移动共用同一控件

## 移动客户端

- **Mobile Client（移动客户端）**：以 Android、iOS / iPadOS 原生交互连接既有 AIChat 服务端，访问聊天、附件、会话扩展与个人设置。
- **Server Endpoint（服务端地址）**：移动客户端配置的 AIChat 服务端根地址，由 HTTP 或 HTTPS、主机、可选端口和部署子路径组成。切换地址同时切换当前账号和会话；登录凭据按服务端分别保存，不写入新配置的地址。
- **Mobile Auth Token（移动端认证令牌）**：移动客户端访问特定服务端 API 的 Bearer token；不同于 Web 客户端依赖的浏览器 cookie。
- **Mobile Release Identity（移动端发布身份）**：Android `applicationId` 和长期发布证书共同确定的应用身份；覆盖升级必须维持该身份，并递增 `versionCode`。
- **Android Trial APK（Android 试装包）**：用临时证书签名的安装包；不能覆盖安装不同证书签名的版本。

## 桌面客户端

- **Desktop Client（桌面客户端）**：Windows x64 与 macOS Apple Silicon 的独立 Electron 原生应用（Ink & Mist 视觉规范）；本地打包 React 渲染器与 `@aichat/shared` 契约，通过主进程无 CORS 代理连接多台自部署 AI Chat 服务端，支持完整聊天、CoT 时间轴、多模态与工作区/RAG 文件能力。
- **Desktop Server Profile（桌面服务端档案）**：桌面端保存的 AI Chat 服务端配置（含 `http://` / `https://`、主机、可选端口和部署子路径，以及每站缓存的品牌名称/主题与 `allowInsecure` 选择）；持久化于 `server-profiles.json`，并支持从旧版 `server.json` 一次性迁移。
- **Desktop Auth Token（桌面端认证令牌）**：桌面端主进程通过 Electron `safeStorage` 按服务器档案隔离保存的 Bearer JWT；渲染器与 `localStorage` 不持有明文令牌，跨站与 401 失效相互隔离。
- **Desktop Media Protocol（桌面端媒体代理协议）**：主进程注册的受权 `aichat-media://` 协议；仅对与目标服务器档案同源的请求与重定向附带 Bearer 令牌，防止跨源泄露。

## 发布

- **Unified Release（统一合页发布）**：`main` 上的 `vX.Y.Z` Tag 对应一个 GitHub Release，包含 Windows x64、macOS arm64、Android 与 iOS 的安装包及各自的 `.sha256`；同版本镜像使用 `:vX.Y.Z`，部署用的 `:latest` 由 `main` 构建更新。见 [ADR-0055](docs/adr/0055-unified-release-and-version-sync.md)。
- **Release Baseline（版本基线）**：未注入构建元数据时显示的版本引入提交及其北京时间；注入后显示实际构建提交。

## Skill

- **System Skill（系统级 Skill）**：对所有拥有权限的用户可见且可用的 Skill
- **User-private Skill（用户私有 Skill）**：归属于单个注册用户的 Skill，仅对该用户可发现和可用，其他用户不可见
- **Skill Owner（Skill 所有者）**：拥有用户私有 Skill 的已登录且处于可用状态的注册用户；匿名用户不能成为 Skill 所有者
- **Skill Identity（Skill 身份）**：系统分配给一项已安装 Skill 的稳定身份，用于准确引用和校验其归属
- **Skill Slug（Skill 标识名）**：供用户识别、搜索和展示的可读名称，不承担运行时唯一身份
- **Skill Package（Skill 包）**：内容不可变且不包含用户状态的 Skill 文件集合，相同内容可以被多个独立安装引用
- **Managed Skill Dependency（受管 Skill 依赖）**：由 Skill 版本预先声明并锁定、通过受控构建过程安装的运行依赖
- **Skill Dependency Environment（Skill 依赖环境）**：为特定 Skill 版本和运行平台生成的不可变依赖集合，不与宿主机全局环境混用
- **Installed Skill（已安装 Skill）**：已加入某个用户私有 Skill 集合、可供该用户选择的 Skill；已安装不代表已在任何会话启用
- **Session-enabled Skill（会话启用 Skill）**：已绑定到一个特定聊天会话、仅在该会话中可被选择和运行的已安装 Skill
- **Pinned Skill Version（会话固定 Skill 版本）**：会话启用时选定的具体 Skill 版本，不随用户私有库中的版本升级而自动改变
- **Skill Runtime Workspace（Skill 运行工作区）**：一次 Skill 运行可写入的隔离空间，其内容不与其他用户或会话共享
- **Skill Version（Skill 版本）**：内容身份稳定、可被独立评估和管理的一份 Skill
- **Approved Skill Version（已批准 Skill 版本）**：获准运行的特定 Skill 版本；其批准不延伸到同一来源的其他版本
- **Instruction-only Skill（纯指令型 Skill）**：只提供说明、知识或工作流程，不包含可执行代码、运行时依赖或额外权限的 Skill
- **Executable Skill（可执行型 Skill）**：包含脚本、运行时依赖或额外权限，能够在模型指令之外执行操作的 Skill
- **Skill Sandbox（Skill 沙箱）**：可执行型第三方 Skill 的强制隔离运行边界，不允许降级为宿主机直接执行
- **Skill Capability（Skill 能力）**：可执行型 Skill 明确声明的一类运行访问权限，未声明的能力默认不可用
- **Skill Capability Grant（Skill 能力授权）**：授予特定 Skill 版本的一组已批准能力，不延伸到其他版本或未声明的访问范围
- **Skill Secret Requirement（Skill 密钥需求）**：Skill 版本声明的命名密钥需求，只描述用途和名称，不包含密钥值
- **Skill Secret Binding（Skill 密钥绑定）**：Skill 所有者将自己的私有密钥关联到已安装 Skill 的关系，仅供获批版本按已声明名称使用
- **Skill Visibility（Skill 可见性）**：Skill 的可发现与可用范围属性，至少区分系统级与用户私有两种级别
- **Curated Skill Source（可信 Skill 源）**：由系统管理员认可并维护、允许用户无需人工审核即可安装其中 Skill 的第三方来源
- **Custom Skill Source（自定义 Skill 源）**：由用户提交且尚未获得系统管理员认可的第三方 Skill 来源；其中的 Skill 在获得认可前不可运行
- **Skill Source Status（Skill 来源状态）**：来源是否参与商店同步、新安装和更新的状态；停用来源不改变用户已经安装的 Skill
- **Skill Store Index（Skill 商店索引）**：系统从 Skill 来源同步并保存的可发现 Skill 快照，供用户在来源暂时不可用时继续浏览
- **Skill Store Item（Skill 商店项）**：商店中可被独立选择和安装的单个 Skill；批量安装仍由多个独立商店项组成
- **Skill License Status（Skill 许可证状态）**：系统依据 Skill 的明确许可条款判定其是否可以直接安装的合规状态
- **Skill Compliance Baseline（Skill 合规基线）**：系统内置并持续维护的可信来源、受管依赖源和强制阻断规则集合；满足基线只代表允许安装，不代表获得可执行权限
- **Skill Resource Quota（Skill 资源配额）**：限制单个用户可安装数量、逻辑存储占用、并发运行和依赖构建数量的资源边界；超额不删除已有数据
- **Skill Uninstallation（Skill 卸载）**：移除 Skill 所有者的安装、配置、密钥和会话启用关系，同时保留既有消息与执行审计

## MCP

- **MCP Server（MCP 服务）**：通过 Model Context Protocol 暴露外部工具、资源或提示的服务；不同于 Skill，MCP 服务不是模型指令或工作流程本身
- **Remote MCP Server（远程 MCP 服务）**：已由第三方或管理员运行、通过网络端点接入的 MCP 服务；普通用户只能直接连接这类 MCP 服务
- **Local Package MCP Server（本地包型 MCP 服务）**：需要系统安装并启动的软件包形式 MCP 服务；只能由管理员安装为系统级能力
- **MCP Gateway（MCP 网关）**：系统用于托管本地包型 MCP 服务进程、隔离运行边界并代理 MCP 调用的服务边界
- **MCP Installation（MCP 安装）**：MCP 服务加入系统级或用户私有集合的元数据记录；它提供可配置模板，已安装不代表任何用户或会话可调用
- **MCP Connection（MCP 连接）**：用户或系统基于 MCP 安装创建的连接实例，保存普通配置、密钥绑定、连接状态和启用状态；连接是 MCP 服务可调用的最小配置单位
- **System-shared MCP Connection（系统共享 MCP 连接）**：管理员显式允许多用户共同调用的系统级 MCP 连接，使用系统级配置和密钥并受配额与审计约束
- **MCP Binding（MCP 绑定）**：将 MCP 连接在系统、用户、会话或 Battle 模型范围内启用或禁用的关系
- **MCP Tool Runtime（MCP 工具运行时）**：首版 MCP 运行链路，仅包含工具发现、工具调用和工具清单变更处理
- **MCP Tool Cache（MCP 工具缓存）**：系统从 MCP 连接读取并保存的工具清单快照，用于展示、搜索和调用校验
- **MCP Tool Set Revision（MCP 工具集版本）**：MCP 连接工具清单快照的稳定版本，用于判断会话启用时看到的工具集合是否已经过期
- **MCP Tool Identity（MCP 工具身份）**：由 MCP 连接和原始工具名共同构成的稳定工具身份；原始工具名不能单独作为系统内唯一标识
- **Pinned MCP Tool（固定 MCP 工具）**：被用户或管理员选中并允许直接暴露给模型的 MCP 工具
- **MCP Progressive Discovery（MCP 渐进发现）**：模型先通过轻量搜索和详情查询发现 MCP 工具，再按名称调用目标工具的方式
- **MCP Policy Boundary（MCP 策略边界）**：管理员定义的 MCP 最高允许范围，决定来源、连接、工具类别或调用是否允许进入运行时
- **MCP Runtime Confirmation（MCP 运行时确认）**：当前会话用户在敏感 MCP 工具调用前进行的允许或拒绝决策
- **MCP Global Gate（MCP 全局总闸）**：管理员控制 MCP 能力、来源或安装是否可被使用的最高优先级开关；用户和会话不能绕过全局总闸
- **MCP Secret Binding（MCP 密钥绑定）**：用户或管理员将私有凭据关联到已安装 MCP 服务的关系；凭据只用于对应 MCP 服务连接或调用
- **MCP Registry Source（MCP 注册表来源）**：提供 MCP 服务发现、版本和安装元数据的外部来源，包括官方注册表、市场和组织自建目录
- **Built-in MCP Market（内置 MCP 市场）**：系统内置的 MCP 服务发现目录，聚合远程 MCP 服务、仓库链接、主页和安装元数据；出现在市场中不代表已获准运行
- **MCP Runtime Client（MCP 运行时客户端）**：后端连接 MCP 端点或网关容器、完成协议握手与工具发现/调用的运行时组件；不属于 MCP 安装元数据
- **MCP Gateway Container（MCP 网关容器）**：承载本地包型 MCP 进程的受限容器，替代宿主机直接执行；容器退出即视为连接失效

## Extension

- **Extension Install Tool（扩展安装工具）**：模型可调用的安装入口（`install_extension`），按用户给出的仓库链接完成识别、安装与启用；不是设置页面的表单流程
- **Extension Source（扩展来源）**：用户提供、以 GitHub 仓库地址表达的待安装能力来源；解析后得到 owner/repo/ref 与可选子目录
- **Extension Install Plan（扩展安装计划）**：识别层对来源的判定结果，包含扩展类型、传输方式、启动命令或端点、环境变量需求与判定依据；安装器只消费这一份结构
- **Extension Auto-detection（扩展自动识别）**：只读取仓库白名单清单文件来判定扩展类型与运行方式，不整包下载、不执行仓库代码
- **Extension Install Intent（扩展安装意图）**：消息中出现 GitHub 仓库链接时触发的信号，用于决定是否把请求放进工具循环
