---
status: accepted
---

# 双令牌认证与服务端设备会话（AuthSession）

## 背景

此前认证架构仅签发单枚无状态 24 小时 JWT，并在解析 actor 时通过 `Set-Cookie` 执行滑动续期。这套机制仅覆盖依赖 HttpOnly Cookie 的 Web 浏览器：桌面端（Electron `safeStorage` + Bearer，见 [ADR 0053](0053-desktop-standalone-ink-mist-client.md)）与移动端（Expo `SecureStore` + Bearer，见 [ADR 0026](0026-android-client-uses-react-native-expo.md) / [ADR 0051](0051-mobile-cross-platform-ink-mist-and-unsigned-ci.md)）收不到 `Set-Cookie` 续签结果，即便持续活跃也会在登录 24 小时后硬过期；此外缺乏按客户端区分的会话寿命、缺乏服务端真实登出/吊销能力，且修改密码错密码返回 `401` 与鉴权失效混用状态码。

## 决策

1. **短寿命 Access JWT + 服务端 `AuthSession` 刷新令牌**：
   - 在 SQLite 新增 `auth_sessions` 表（Prisma 模型 `AuthSession`），每台已登录设备对应一条记录，只保存 48 字节高熵不透明刷新令牌的 SHA-256 哈希（`tokenHash`）、上一枚令牌哈希（`previousTokenHash`）与并发宽限截止时间（`previousTokenValidUntil`），以及 `clientType`、`deviceName`、`userAgent`、`ipAddress`、`lastUsedAt`、`expiresAt`、`revokedAt`。
   - Access JWT 携带会话标识 `sid`，默认 TTL 为 1 小时（`JWT_ACCESS_TTL_SECONDS`，钳制 60s–30d；未配置时兼容回落旧环境变量 `JWT_TTL_SECONDS`）。
   - `AuthContextService` 遇到含 `sid` 的令牌时实时校验对应 `AuthSession` 未被撤销且未过期；不含 `sid` 的升级前旧令牌继续工作至自身 `exp`，并保留旧 Cookie 滑动续期兼容以实现平滑过渡。

2. **按客户端区分的刷新令牌传输与寿命**：
   - 登录与注册接口通过请求体 `clientType` 或请求头 `X-Client-Type` 识别 `web` / `desktop` / `mobile`（缺省 `web`），并可选记录 `deviceName` / `X-Device-Name`。
   - **Web**（默认 14 天，`AUTH_REFRESH_WEB_TTL_SECONDS`）：Access JWT 写入 `token` Cookie（`Path=/`，`HttpOnly`，`SameSite=Lax`），Refresh Token 写入 `refresh_token` Cookie（`Path=/api/auth`，`HttpOnly`，`SameSite=Lax`），响应 JSON 省略 `refreshToken` 明文。
   - **Desktop / Mobile**（默认 90 天，`AUTH_REFRESH_CLIENT_TTL_SECONDS`）：通过响应 JSON 返回 `refreshToken`、`accessExpiresAt`、`refreshExpiresAt`、`sessionId`，由各端加密存入本机凭据库，不再依赖 Cookie。

3. **单次轮换、并发宽限与重放吊销（`POST /api/auth/refresh`）**：
   - 正常刷新时以 `updateMany(where: { id, tokenHash, revokedAt: null })` 原子轮换令牌并按对应 `clientType` 滑动延长 `expiresAt`，同时把旧哈希写入 `previousTokenHash` 并设置默认 60 秒的宽限期（`AUTH_REFRESH_GRACE_SECONDS`，钳制 0–300s）。
   - 宽限期内并发重复到达的旧刷新令牌不再次轮换、不吊销会话，直接签发新 Access JWT 且响应省略 `refreshToken`（客户端保留已存储的最新刷新令牌）。
   - 超过宽限期的旧令牌重放立即标记 `revokedAt` 并返回 `401 AUTH_SESSION_REVOKED`。

4. **结构化错误码与设备会话管理**：
   - 跨端契约 `ApiResponse.code` 引入 `AuthErrorCode`（`AUTH_TOKEN_EXPIRED`、`AUTH_TOKEN_INVALID`、`AUTH_TOKEN_MISSING`、`AUTH_REFRESH_EXPIRED`、`AUTH_REFRESH_INVALID`、`AUTH_SESSION_REVOKED`、`AUTH_ACCOUNT_DISABLED`、`AUTH_ACCOUNT_PENDING`、`AUTH_PASSWORD_INCORRECT`、`AUTH_INVALID_CREDENTIALS`）。
   - Access JWT 过期仅返回 `401 AUTH_TOKEN_EXPIRED` 且只清 `token` Cookie，不误删 `refresh_token` Cookie；`PUT /api/auth/password` 当前密码错误改为返回 `400 AUTH_PASSWORD_INCORRECT`，避免触发客户端全局 401 登出。
   - 新增设备会话管理接口：`GET /api/auth/sessions`、`DELETE /api/auth/sessions/:id`、`POST /api/auth/sessions/revoke-others`。`POST /api/auth/logout` 撤销当前会话并清理双 Cookie；用户改密撤销其他设备会话（保留当前设备）；管理员禁用用户或重置密码立即撤销其全部会话。
