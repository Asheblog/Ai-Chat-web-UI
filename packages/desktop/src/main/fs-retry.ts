const TRANSIENT_FS_ERROR_CODES = new Set(["EBUSY", "EPERM", "EACCES"]);

export const DEFAULT_FS_RETRY_DELAYS_MS = [25, 50, 100] as const;

export function isTransientFsLockError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code;
  return typeof code === "string" && TRANSIENT_FS_ERROR_CODES.has(code);
}

function waitMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Bounded retry for transient Windows file lock errors (AV scanners, indexer, atomic rename races).
 * Executes 1 initial attempt + `retryDelaysMs.length` retries (default: 4 attempts total).
 */
export async function withTransientFsRetry<T>(
  operation: () => Promise<T>,
  retryDelaysMs: readonly number[] = DEFAULT_FS_RETRY_DELAYS_MS,
): Promise<T> {
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      if (!isTransientFsLockError(error) || attempt >= retryDelaysMs.length) {
        throw error;
      }
      const delay = retryDelaysMs[attempt] ?? 0;
      attempt += 1;
      await waitMs(delay);
    }
  }
}
