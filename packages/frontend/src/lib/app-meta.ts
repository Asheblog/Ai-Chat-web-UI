export const APP_RELEASE_VERSION = '2.2.1'

// 未注入构建元数据时，使用引入该版本的提交。
export const APP_HEAD_COMMIT = process.env.NEXT_PUBLIC_APP_HEAD_COMMIT?.trim() || 'ca6c8c8'

/** 构建提交或版本基线的北京时间（分钟精度） */
export const APP_HEAD_COMMIT_AT = process.env.NEXT_PUBLIC_APP_HEAD_COMMIT_AT?.trim() || '2026-12-10 11:30'

/**
 * 系统版本标识：发布版本号 + 提交时间 + 短 commit。
 * 用于关于页、health 等展示；Docker 构建期通过 NEXT_PUBLIC_APP_* 自动注入，本地源码构建回退默认版本。
 */
export const APP_VERSION =
  process.env.NEXT_PUBLIC_APP_VERSION?.trim() ||
  `v${APP_RELEASE_VERSION} · ${APP_HEAD_COMMIT_AT} · ${APP_HEAD_COMMIT}`

export const PROJECT_NAME = 'AIChat'

export const PROJECT_URL = 'https://github.com/Asheblog/Ai-Chat-web-UI'

/** 侧栏页脚展示用短地址（无协议） */
export const PROJECT_HOST_PATH = 'github.com/Asheblog/Ai-Chat-web-UI'

export const APP_COMMIT_BASE_URL = 'https://github.com/Asheblog/Ai-Chat-web-UI/commit'

export const APP_UPDATE_DATE = '2026-12-10'

export const APP_UPDATE_SCOPE = 'v2.2.1 近期核心更新'

export const APP_UPDATE_NOTES = [
  {
    commit: '131d217',
    summary: '修复移动端复制选中文本时丢失原文空白与换行、桌面端托盘左键无法唤回主窗口的回归。',
  },
  {
    commit: '6e63374',
    summary: '移动端支持自由选择并复制指定文字内容（跨段落、分平台弹窗），桌面端支持关闭窗口最小化到托盘、点击托盘快速唤醒与右键菜单彻底退出。',
  },
  {
    commit: '053ae81',
    summary: '稳定系统连接面板认证类型选择交互与测试断言。',
  },
  {
    commit: 'bbf7dc9',
    summary: '合入全仓缓存安全隔离、LLM Prompt Caching、HTTP 压缩与 SQLite PRAGMA 性能优化。',
  },
  {
    commit: 'bd1b1e5',
    summary: '同步桌面端 v1.0.2 与移动端 v1.0.5 版本标识，完成统一合页发布前客户端对齐。',
  },
  {
    commit: 'cdc884b',
    summary: '修复令牌刷新与切换账号时的服务端设备会话保持及隔离问题。',
  },
  {
    commit: 'edfb4bf',
    summary: '上线双令牌认证与服务端设备会话（AuthSession），覆盖 Web、Desktop 与 Mobile 三端。',
  },
  {
    commit: '8576c1d',
    summary: '桌面端升级全宽对话布局与紧凑四页签设置弹窗，并优化多窗口响应式体验。',
  },
] as const
