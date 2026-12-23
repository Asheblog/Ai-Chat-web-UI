export interface CombinedAbortSignal {
  signal: AbortSignal
  cleanup: () => void
}

export const combineAbortSignals = (
  ...signals: Array<AbortSignal | undefined>
): CombinedAbortSignal => {
  const controller = new AbortController()
  const cleanups: Array<() => void> = []

  for (const signal of signals) {
    if (!signal) continue
    if (signal.aborted) {
      controller.abort(signal.reason)
      break
    }
    const onAbort = () => controller.abort(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    cleanups.push(() => signal.removeEventListener('abort', onAbort))
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      for (const cleanup of cleanups) cleanup()
    },
  }
}

export const withAbortSignal = <T>(operation: () => Promise<T>, signal?: AbortSignal | null): Promise<T> => {
  if (signal?.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal?.reason)
    signal?.addEventListener('abort', onAbort, { once: true })
    const cleanup = () => signal?.removeEventListener('abort', onAbort)
    try {
      operation().then(
        (value) => { cleanup(); resolve(value) },
        (error) => { cleanup(); reject(error) },
      )
    } catch (error) {
      cleanup()
      reject(error)
    }
  })
}
