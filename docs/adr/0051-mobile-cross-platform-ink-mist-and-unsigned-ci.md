---
status: accepted
---

# 移动端重构为 Android + iOS 跨平台原生应用，并启用无签名 GitHub CI 发布

> 发布入口由 [ADR-0055](0055-unified-release-and-version-sync.md) 取代；Android 签名身份与 iOS 侧载策略继续沿用。

## 背景

此前 `packages/mobile` 仅包含面向 Android 的早期聊天 MVP（暂停了 GitHub CI 发布），视觉沿用通用蓝色，缺少 iOS 支持、多模态、知识库/MCP/Skill 扩展及多服务器管理能力。项目方无付费 Apple Developer 账号，希望在重构 Android 与 iOS 双端的同时，通过 GitHub Actions 产出可直接安装的 Android APK 与未签名 iOS `.ipa`（供侧载使用）。

## 决策

1. **继续以 Expo SDK 56 + React Native 0.85 为双端载体**：复用 `@aichat/shared`（SSE 解析、CoT 时间轴、品牌主题、LaTeX 归一化、图片限制），新增多服务器隔离持久化、相机/相册/文档上传、模型与扩展管理、Markdown/代码/公式渲染及平板分栏自适应。
2. **UI 对齐 Web 端 Ink & Mist 视觉规范**：在 Figma 建立独立设计文件（`rwYFsmLNiRYjKWSqnFrQY4`），实现浅色雾纸与深色墨绿双模式语义变量，并同步服务端 `/api/settings/branding` 品牌色。
3. **恢复移动端 GitHub CI 和 Release，增加无需付费证书的分发路径**：
   - **Android 试装**：四项签名变量都未配置时，`keytool` 生成临时自签名证书，产出可全新安装的 APK。CI 每次生成新证书，无法覆盖升级历史 APK 或上次 CI 的试装包。
   - **Android 覆盖升级**：沿用 [ADR 0027](0027-android-release-uses-self-managed-signing-and-tagged-github-releases.md) 的原证书与递增的 `versionCode`；签名配置不完整时构建失败，正式发布校验原证书指纹。
   - **iOS 侧载**：在 `macos-15` 上以 `CODE_SIGNING_ALLOWED=NO` 编译 `arm64` Release 包并封装 `Payload/*.app`。未签名 IPA 需由侧载工具签名，或由兼容的 TrollStore 设备直接导入。
   - **发布门槛**：`mobile-ci.yml` 构建 PR / `main` 的试装产物；`mobile-release.yml` 只发布版本匹配、提交已进入 `origin/main` 的 `mobile-vX.Y.Z` Tag，不覆盖历史资产。

## 移动端服务器品牌

移动端从公开的 `/api/settings/branding` 读取文字品牌（`brand_text`）与品牌色，并按服务器档案缓存。连接、恢复和回到前台时刷新；刷新失败保留该服务器的缓存，不把品牌带到其他服务器。连接页只显示当前编辑地址对应的品牌。

「同步服务端品牌色」仅控制颜色覆盖，不影响用于识别服务器的名称。未自定义品牌时沿用移动端默认文案。现有服务器档案可直接使用，无需迁移。

## 移动端思考过程默认展示

「默认展开思维链」是本机展示偏好，默认关闭。开启时，生成中与历史回复默认显示过程时间轴和思考正文，已完成的工具步骤仍保持摘要；用户对单条回复的手动选择优先。历史列表只带工具摘要，首次展开时补齐详情，成功后不因刷新或重复展开再请求；失败可下拉刷新重试。此偏好不改变模型是否深度思考，也不改变 Web 的默认展示。

## 原生软键盘避让

Expo 的 Android 窗口使用 `resize`，弹层有各自的原生窗口。聊天、设置、登录、服务端设置、底部弹层和会话重命名统一使用 `KeyboardAvoidingContainer`。Android 将 Fabric 测得的容器底边换算到键盘事件所在的屏幕坐标，再补齐重叠量。应用页面使用顶部安全区校正原点，铺满系统栏的原生弹层不加这段偏移；窗口已缩到键盘顶部时不重复补齐。`keyboardDidHide` 清除避让，保留页面自身的留白。这样绕开 React Native 0.85 把 Android 收起事件交给键盘变化处理函数导致的残留空白。iOS 继续使用原生 `KeyboardAvoidingView`。

## Markdown 表格手势

在纵向聊天列表内，横向拖动应留在 Markdown 表格中，纵向拖动应继续滚动聊天。iOS 使用原生滚动视图的方向锁；Android 通过 Expo 预生成插件注册 React Native 的横向滚动管理器，仅在带表格标记且内容可横向滚动的视图中仲裁方向。代码块、公式块和输入区维持各自的滚动行为；双端仍可长按选择表格文本。

Android 的仲裁代码进入原生 APK；Expo Go 或仅更新 JS 不会安装它。升级 Expo 或 React Native 时，应重新检查预生成注册和原生构建。

本决定替代 [ADR 0049](0049-desktop-reuses-hosted-web-and-separates-release.md) 中暂停 Android 自动构建和发布的一条：双端需要可复验的安装产物，试装不再依赖长期证书。原 Android 发布身份、历史产物及桌面发布流程均沿用各自的约定。
