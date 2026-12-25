/**
 * Remembers what failed lately, by key, so that background work asks again
 * later instead of on every pass: after `baseMs` the first time, then twice as
 * long each time up to `maxMs`. Held in memory, so a restart tries everything.
 */
export function createBackoff({
  baseMs,
  maxMs,
}: {
  baseMs: number;
  maxMs: number;
}) {
  const entries = new Map<string, { failures: number; retryAt: number }>();
  return {
    waiting: (key: string): boolean =>
      (entries.get(key)?.retryAt ?? 0) > Date.now(),
    failed(key: string): void {
      const failures = (entries.get(key)?.failures ?? 0) + 1;
      const delay = Math.min(maxMs, baseMs * 2 ** (failures - 1));
      entries.set(key, { failures, retryAt: Date.now() + delay });
    },
    succeeded(key: string): void {
      entries.delete(key);
    },
    clear(): void {
      entries.clear();
    },
  };
}
