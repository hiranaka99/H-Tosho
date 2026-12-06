/**
 * Shared plumbing for warming lazy JS chunks ahead of need: a memoized import
 * that `React.lazy` and a preload can both call, and an idle-time pump.
 */

/**
 * Memoize a dynamic import so every caller shares one request. A failed load is
 * forgotten, so a later render or preload can retry.
 */
export function memoImport<T>(load: () => Promise<T>): () => Promise<T> {
  let pending: Promise<T> | null = null;
  return () => {
    pending ??= load().catch((error: unknown) => {
      pending = null;
      throw error;
    });
    return pending;
  };
}

/** Start a chunk download without waiting; `React.lazy` surfaces any failure on render. */
export function preloadChunk(load: () => Promise<unknown>): void {
  void load().catch(() => {
    /* React.lazy retries and surfaces the error when the chunk renders. */
  });
}

function isConstrainedConnection(): boolean {
  if (typeof navigator === "undefined" || !("connection" in navigator)) {
    return false;
  }
  const connection: unknown = Reflect.get(navigator, "connection");
  if (!connection || typeof connection !== "object") return false;
  const saveData: unknown = Reflect.get(connection, "saveData");
  const effectiveType: unknown = Reflect.get(connection, "effectiveType");
  return (
    saveData === true || effectiveType === "2g" || effectiveType === "slow-2g"
  );
}

/**
 * After `settleMs`, load each chunk in turn during browser idle slices, unless
 * the user enabled Data Saver or is on a 2G link. Returns a cancel function.
 */
export function scheduleIdlePreload(
  loaders: readonly (() => Promise<unknown>)[],
  settleMs = 1500
): () => void {
  if (typeof window === "undefined" || isConstrainedConnection()) {
    return () => {};
  }
  let cancelled = false;
  let stepTimer: number | null = null;
  let idleId: number | null = null;
  let index = 0;

  const pumpNext = () => {
    idleId = null;
    stepTimer = null;
    if (cancelled || index >= loaders.length) return;
    preloadChunk(loaders[index++]);
    if (index < loaders.length) scheduleNext();
  };

  const scheduleNext = () => {
    if (cancelled) return;
    if (typeof window.requestIdleCallback === "function") {
      idleId = window.requestIdleCallback(pumpNext, { timeout: 2000 });
    } else {
      stepTimer = window.setTimeout(pumpNext, 150);
    }
  };

  const settleTimer = window.setTimeout(scheduleNext, settleMs);
  return () => {
    cancelled = true;
    window.clearTimeout(settleTimer);
    if (stepTimer !== null) window.clearTimeout(stepTimer);
    if (idleId !== null && typeof window.cancelIdleCallback === "function") {
      window.cancelIdleCallback(idleId);
    }
  };
}
