# ADR-0056：桌面端直接复用 Web 完整设置界面

- **状态**：已接受（accepted）
- **日期**：2026-12-12
- **相关**：[ADR-0053](0053-desktop-standalone-ink-mist-client.md)（桌面端独立 Ink & Mist 客户端）、[ADR-0054](0054-dual-token-auth-and-device-sessions.md)（双令牌与设备会话）

## 背景

桌面端（`packages/desktop`，Electron）此前只有自建的紧凑四页签设置弹窗（外观与常规 / 个人偏好 / 对话默认 / 账号与服务器）。用户在桌面端无法访问 Web 已有的完整设置能力：

- 个人设置：偏好（头像、用户名、界面主题）、个人 Skills、分享管理、账号安全、关于；
- 管理员系统设置：概览、模型连接、模型管理、知识库、MCP / Skill 扩展、用户审批、品牌配色、日志与审计等全部叶子页，以及设置搜索与「跳转后卡片定位」提醒。

这导致同一账号在 Web 与桌面端能看到的功能不一致，管理员必须打开浏览器才能完成系统配置。移动端则相反：屏幕尺寸与交互形态决定了它需要保留精简设置，不需要也不适合承载完整设置树。

## 决策

**桌面端在渲染进程内直接打包并复用 `packages/frontend/src/components/settings/**` 的完整设置界面，移动端保持现有精简设置不变。**

实现要点：

1. **组件复用而非 iframe / 远程页 / 分叉复制**：桌面端 bundle 中直接引用 Web 的设置组件（`SettingsShell`、`PersonalPreferencesPage`、`renderSystemLeaf`、`SettingsSearch` 等），行为、文案与视觉与 Web 端天然一致，不存在两套实现长期漂移的问题。
2. **请求走主进程 IPC，而非渲染进程直连**：Web 的 `@/lib/api` 被别名到 `desktop-http-client.ts`，用自定义 axios adapter 把每个请求转成 `apiProxy` 调用（`rawEnvelope`、`responseType: "binary"`、多文件 `uploadMultipart`）。令牌始终只在主进程 `safeStorage` 内，渲染进程零明文令牌，延续 ADR-0053 的安全边界；桌面端 `package.json` 保持**零 runtime `dependencies`**（新依赖全部进入 `devDependencies`，由 Vite 打包进 `dist-renderer`）。
3. **Next.js 依赖用 shim 替换**：`next/dynamic`、`next/link`、`next/navigation`、`next-themes` 由 `packages/desktop/src/renderer/web-settings/shims/**` 提供桌面语义（`Link` 跳转改为设置内切页、外链交系统浏览器；`useTheme` 绑定桌面 `preferences.themeMode`）。
4. **样式隔离**：Tailwind 的 `base` 初始化实用类需要的内部变量，但禁用全局 preflight（`corePlugins.preflight = false`）。关键重置只在 `.web-settings-root` 和 Radix 浮层内生效，并让其优先级低于实用类，避免影响桌面聊天样式或覆盖 Web 组件的视觉样式。
5. **CSS 变量冲突解决**：桌面 `tokens.css` 在 `:root` 用 hex 定义 `--border` / `--surface` / `--primary` 等变量，而 Web 期望 HSL 三元组。做法是把 Web 需要的同名变量在作用域内映射到 `--ws-*` 前缀（`--ws-border` / `--ws-surface` / `--ws-primary` …），**绝不覆盖 `:root` 既有 hex 变量**；非冲突变量由 `applyThemeToDocument` 写入 HSL 三元组，并同时跟随浅色 / 深色 / 自定义品牌色。
6. **懒加载守住凭据边界断言**：`SettingsView` 用 `React.lazy` 加载 `DesktopWebSettingsHost`，`App.tsx` 只 import 零前端依赖的 `runtime-context.ts`。这样登录前渲染进程不会引入前端 zustand store，`App.smoke.test.tsx` 的 `window.localStorage.length === 0` 断言继续成立。
7. **状态回写**：设置页内的改名 / 头像 / 品牌色保存后，宿主通过 `onUserUpdated` / `onBrandingChanged` 回写桌面端会话与品牌缓存；账号切换、登出、切站时调用 `resetDesktopWebSettingsIfLoaded()` 彻底清理 Web 设置域状态（含 Web 端 localStorage 残留键）。
8. **桌面专属设置并入同一棵树**：新增「桌面客户端」分区（`桌面与对话偏好`、`服务器与账号`），承载关闭到托盘、发送快捷键、完成通知、品牌色同步、新对话默认能力、多服务器管理与退出登录，避免用户在 Web 设置与桌面设置之间来回切换。

## 后果

- **正面**：桌面端与 Web 端的设置能力完全一致；管理员可在桌面端完成全部系统配置；文案与视觉零漂移；桌面专属偏好仍在本机可见可改。
- **代价**：桌面渲染进程的 bundle 体积增加（完整设置闭包约 1.3 万行代码 + Radix / axios / Tailwind 运行时）；`packages/frontend/src/**` 成为桌面端的隐式构建输入，`desktop-ci.yml` 必须把该路径加入触发条件；`packages/desktop` 的 devDependencies 需要与 Web 端关键依赖版本对齐。
- **不变**：移动端设置保持精简；ADR-0053 的凭据边界（渲染进程零明文令牌）与「桌面端零 runtime dependencies」约束继续有效。

## 备选方案与否决理由

| 方案 | 否决理由 |
| --- | --- |
| 嵌入远程 Web 页面（iframe / `WebContentsView`） | 桌面端会退回「站点外壳」，离线与自签名证书场景不可用，且与 ADR-0053 的独立客户端定位冲突。 |
| 复制一份桌面端专用设置实现 | 双份实现必然漂移，系统设置叶子页每次迭代都要改两处，维护成本远高于一次性适配成本。 |
| 只嵌 Web 系统设置、桌面偏好单独保留 | 用户需要在两套 UI 之间切换，命名与排版不一致，且搜索无法覆盖桌面项。 |
