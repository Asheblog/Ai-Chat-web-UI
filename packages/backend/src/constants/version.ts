export const APP_SEMVER = '2.2.1'

// 未注入构建元数据时，使用引入该版本的提交。
export const APP_HEAD_COMMIT = '131d217'

export const APP_HEAD_COMMIT_AT = '2026-12-10 11:21'

export const DEFAULT_APP_VERSION = `v${APP_SEMVER} · ${APP_HEAD_COMMIT_AT} · ${APP_HEAD_COMMIT}`

/**
 * 解析运行时应用版本：优先显式注入，其次环境变量 APP_VERSION，最后回退默认版本。
 * 空白字符串视为未配置并触发回退。
 */
export function resolveAppVersion(explicit?: string): string {
  return explicit?.trim() || process.env.APP_VERSION?.trim() || DEFAULT_APP_VERSION
}
