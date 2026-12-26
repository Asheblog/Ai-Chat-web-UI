export const APP_RELEASE_VERSION = '2.6.1'

// 未注入构建元数据时，使用引入该版本的提交。
export const APP_HEAD_COMMIT = process.env.NEXT_PUBLIC_APP_HEAD_COMMIT?.trim() || '1a7d806'

/** 构建提交或版本基线的北京时间（分钟精度） */
export const APP_HEAD_COMMIT_AT = process.env.NEXT_PUBLIC_APP_HEAD_COMMIT_AT?.trim() || '2026-12-26 11:19'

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

export const APP_UPDATE_DATE = '2026-12-26'

export const APP_UPDATE_SCOPE = 'v2.6.1 近期核心更新'

export const APP_UPDATE_NOTES = [
  {
    commit: '5681e0f',
    summary:
      '修复 Windows 桌面端跨盘覆盖升级与托盘进程占用问题；加固后端 SQLite 凭据保存并发重试，并将自动发布收敛为 Windows 与 Android 安装包。',
  },
  {
    commit: '963b07e',
    summary:
      'DeepSeek 联网搜索支持按站点和日期筛选、用文字搜图和用图片找相似图。搜索过程面板可预览结果图片，临时链接不可用时会尝试其他地址。',
  },
  {
    commit: 'f708161',
    summary:
      '网页读取可接入 YouTube 视频列表和 Supadata 字幕，默认只取原生字幕。管理员可以开启 Jina Reader 云端回退，并在系统设置中加密保存服务密钥。',
  },
] as const
