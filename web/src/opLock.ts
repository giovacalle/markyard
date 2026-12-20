/**
 * Cross-tab exclusive Web Lock for a single S3 folder operation (`markyard-op:<opId>`).
 * Prevents two tabs sharing the same IndexedDB from running the same batched folder op at once.
 * Falls back to running `fn` directly when `navigator.locks` is unavailable.
 */
export function withOpLock<T>(opId: string, fn: () => Promise<T>): Promise<T> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  if (typeof locks?.request === "function") {
    return locks.request(`markyard-op:${opId}`, () => fn()) as Promise<T>;
  }
  return fn();
}
