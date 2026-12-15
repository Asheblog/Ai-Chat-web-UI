export const APP_RELEASE_VERSION = '2.4.0'

// 未注入构建元数据时，使用引入该版本的提交。
export const APP_HEAD_COMMIT = process.env.NEXT_PUBLIC_APP_HEAD_COMMIT?.trim() || '02df4be'

/** 构建提交或版本基线的北京时间（分钟精度） */
export const APP_HEAD_COMMIT_AT = process.env.NEXT_PUBLIC_APP_HEAD_COMMIT_AT?.trim() || '2026-12-15 14:50'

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

export const APP_UPDATE_DATE = '2026-12-15'

export const APP_UPDATE_SCOPE = 'v2.4.0 近期核心更新'

export const APP_UPDATE_NOTES = [
  {
    commit: '4954573',
    summary: 'Windows 桌面端与 Android 移动端支持检查客户端更新、查看更新说明，并前往 GitHub Releases 下载安装包。',
  },
  {
    commit: 'd6bb676',
    summary:
      '桌面端直接复用 Web 完整设置界面：个人设置、管理员系统设置与设置搜索一应俱全，同时保留桌面专属偏好与多服务器管理。',
  },
  {
    commit: 'c5a406f',
    summary: '加固后端跨模型供应商的历史图片多轮回放兼容处理。',
  },
  {
    commit: 'edf1642',
    summary: '支持在多轮对话上下文中回放历史用户上传的图片。',
  },
  {
    commit: '131d217',
    summary: '修复移动端复制选中文本时丢失原文空白与换行、桌面端托盘左键无法唤回主窗口的回归。',
  },
  {
    commit: '6e63374',
    summary:
      '移动端支持自由选择并复制指定文字内容（跨段落、分平台弹窗），桌面端支持关闭窗口最小化到托盘、点击托盘快速唤醒与右键菜单彻底退出。',
  },
  {
    commit: '053ae81',
    summary: '稳定系统连接面板认证类型选择交互与测试断言。',
  },
  {
    commit: 'bbf7dc9',
    summary: '合入全仓缓存安全隔离、LLM Prompt Caching、HTTP 压缩与 SQLite PRAGMA 性能优化。',
  },
] as const
