/**
 * 安全读写浏览器 localStorage / sessionStorage（统一 try/catch，兼容隐私模式与配额异常）。
 */

const resolveStorage = (kind: 'local' | 'session'): Storage | null => {
  if (typeof window === 'undefined') return null
  try {
    return kind === 'local' ? window.localStorage : window.sessionStorage
  } catch {
    return null
  }
}

export const safeStorageGet = (kind: 'local' | 'session', key: string): string | null => {
  const storage = resolveStorage(kind)
  if (!storage) return null
  try {
    return storage.getItem(key)
  } catch {
    return null
  }
}

export const safeStorageSet = (kind: 'local' | 'session', key: string, value: string): boolean => {
  const storage = resolveStorage(kind)
  if (!storage) return false
  try {
    storage.setItem(key, value)
    return true
  } catch {
    return false
  }
}

export const safeStorageRemove = (kind: 'local' | 'session', key: string): void => {
  const storage = resolveStorage(kind)
  if (!storage) return
  try {
    storage.removeItem(key)
  } catch {
    // ignore
  }
}
