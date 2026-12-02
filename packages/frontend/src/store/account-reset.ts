/**
 * 账号域全局重置协调器（零外部模块依赖，避免 store 间循环导入）。
 *
 * 各 store / hook 缓存模块在初始化时通过 registerAccountResetHandler 注册自身清理函数；
 * auth-store 在 logout / confirmedUnauthorized / setActorContext(null) / user.id 切换时
 * 统一调用 runAccountResetHandlers()，同时清扫浏览器存储中的账号域键。
 */

export type AccountResetHandler = () => void

const resetHandlers = new Set<AccountResetHandler>()

const EXACT_ACCOUNT_STORAGE_KEYS = new Set([
  'aichat:stream-completions',
  'aichat:chat-reading-anchor',
])

export const isAccountScopedStorageKey = (key: string): boolean => {
  if (!key) return false
  if (EXACT_ACCOUNT_STORAGE_KEYS.has(key)) return true
  if (key.startsWith('aichat:custom-request:')) return true
  if (key.startsWith('kb-selected-')) return true
  if (key.startsWith('battle:') && key.endsWith('-run-id')) return true
  if (key.startsWith('aichat.cot_timeline_')) return true
  return false
}

const clearMatchingKeysFromStorage = (storage: Storage | null | undefined): void => {
  if (!storage) return
  try {
    const keysToRemove: string[] = []
    for (let i = 0; i < storage.length; i += 1) {
      const key = storage.key(i)
      if (typeof key === 'string' && isAccountScopedStorageKey(key)) {
        keysToRemove.push(key)
      }
    }
    for (const key of keysToRemove) {
      try {
        storage.removeItem(key)
      } catch {
        // ignore storage remove errors
      }
    }
  } catch {
    // ignore storage access errors
  }
}

export const clearAccountBrowserStorage = (): void => {
  if (typeof window === 'undefined') return
  try {
    clearMatchingKeysFromStorage(window.localStorage)
  } catch {
    // ignore localStorage access errors
  }
  try {
    clearMatchingKeysFromStorage(window.sessionStorage)
  } catch {
    // ignore sessionStorage access errors
  }
}

export const registerAccountResetHandler = (handler: AccountResetHandler): (() => void) => {
  resetHandlers.add(handler)
  return () => {
    resetHandlers.delete(handler)
  }
}

export const runAccountResetHandlers = (): void => {
  for (const handler of Array.from(resetHandlers)) {
    try {
      handler()
    } catch {
      // 单个清理回调失败不得阻断后续账号域清理
    }
  }
  clearAccountBrowserStorage()
}
