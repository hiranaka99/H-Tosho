import type {
  FieldPolicy,
  ProtectedField,
} from "../../../server/src/contracts/metadata";

export interface FieldPolicyQueueOptions {
  /** Reads the latest policy from the query cache (may contain optimistic toggles). */
  getCurrent: () => FieldPolicy | undefined;
  /** Writes an optimistic or authoritative policy into the query cache. */
  setPolicy: (policy: FieldPolicy) => void;
  /** Persists one Field Policy update against an expected server revision. */
  save: (
    lockedFields: ProtectedField[],
    expectedRevision: number
  ) => Promise<FieldPolicy>;
  /** Called once the serialized queue drains with the authoritative policy. */
  onSettled?: (policy: FieldPolicy) => void;
  /** Called when a save fails or conflicts, after rolling back optimistic state. */
  onError?: (error: Error) => void;
}

export interface FieldPolicyQueue {
  /** Optimistically toggles one Protected Field and queues its serialized save. */
  toggle: (field: ProtectedField) => void;
  /** Resolves once all pending saves succeed, or rejects if the chain fails. */
  flush: () => Promise<void>;
}

/**
 * Serializes Field Policy saves for one series with immediate optimistic updates
 * and revision chaining. Each rapid toggle updates the UI on the next frame and
 * sends the next save against the latest server-confirmed revision, preventing
 * spurious 409 conflicts while rolling back cleanly on genuine errors/conflicts.
 */
export function createFieldPolicyQueue(
  options: FieldPolicyQueueOptions
): FieldPolicyQueue {
  let confirmed: FieldPolicy | null = null;
  let running = false;
  const queued: ProtectedField[][] = [];
  let flushWaiters: {
    resolve: () => void;
    reject: (error: Error) => void;
  }[] = [];

  const settleWaiters = (error: Error | null) => {
    const waiters = flushWaiters;
    flushWaiters = [];
    for (const waiter of waiters) {
      if (error) waiter.reject(error);
      else waiter.resolve();
    }
  };

  const drain = async () => {
    running = true;
    try {
      while (queued.length > 0) {
        const nextLocked = queued.shift();
        if (!nextLocked || !confirmed) break;
        const saved = await options.save(nextLocked, confirmed.revision);
        confirmed = saved;
        if (queued.length > 0) {
          // Keep newer optimistic toggles intact while advancing the confirmed revision.
          const current = options.getCurrent();
          options.setPolicy(
            current ? { ...current, revision: saved.revision } : saved
          );
        } else {
          options.setPolicy(saved);
          options.onSettled?.(saved);
        }
      }
      running = false;
      confirmed = null;
      settleWaiters(null);
    } catch (cause) {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      queued.length = 0;
      const rollback = confirmed;
      running = false;
      confirmed = null;
      if (rollback) options.setPolicy(rollback);
      options.onError?.(error);
      settleWaiters(error);
    }
  };

  return {
    toggle: (field) => {
      const current = options.getCurrent();
      if (!current) {
        options.onError?.(new Error("Field protection has not loaded yet"));
        return;
      }
      if (!running) confirmed = current;
      const nextLocked = current.lockedFields.includes(field)
        ? current.lockedFields.filter((key) => key !== field)
        : [...current.lockedFields, field];
      options.setPolicy({ ...current, lockedFields: nextLocked });
      queued.push(nextLocked);
      if (!running) void drain();
    },
    flush: () => {
      if (!running && queued.length === 0) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        flushWaiters.push({ resolve, reject });
      });
    },
  };
}
