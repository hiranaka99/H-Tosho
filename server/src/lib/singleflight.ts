import { abortError, awaitWithSignal } from "./abort.js";

/**
 * Keyed inflight deduplication: concurrent callers with the same key share one
 * pending promise, and the entry is removed as soon as it settles.
 */
export class Singleflight<V> {
  private readonly pending = new Map<string, Promise<V>>();

  run(key: string, load: () => Promise<V>): Promise<V> {
    const existing = this.pending.get(key);
    if (existing) return existing;
    const tracked = load().finally(() => {
      if (this.pending.get(key) === tracked) this.pending.delete(key);
    });
    this.pending.set(key, tracked);
    return tracked;
  }

  has(key: string): boolean {
    return this.pending.has(key);
  }
}

interface AbortableEntry<V> {
  promise: Promise<V>;
  controller: AbortController;
  subscribers: number;
}

/**
 * Keyed inflight deduplication with per-caller `AbortSignal` support:
 * concurrent callers share one upstream request, and the shared request aborts
 * (and evicts immediately) only when every subscriber has cancelled.
 */
export class AbortableSingleflight<V> {
  private readonly entries = new Map<string, AbortableEntry<V>>();

  async run(
    key: string,
    load: (signal: AbortSignal) => Promise<V>,
    signal?: AbortSignal
  ): Promise<V> {
    if (signal?.aborted) throw abortError(signal.reason);
    let entry = this.entries.get(key);
    if (!entry) {
      const controller = new AbortController();
      const promise = load(controller.signal);
      const tracked: AbortableEntry<V> = {
        promise,
        controller,
        subscribers: 0,
      };
      entry = tracked;
      this.entries.set(key, tracked);
      // Attach a noop rejection handler so an all-aborted upstream rejection
      // never triggers unhandledRejection.
      void promise
        .catch(() => undefined)
        .finally(() => {
          if (this.entries.get(key) === tracked) this.entries.delete(key);
        });
    }

    const active = entry;
    let waiting = true;
    active.subscribers++;
    try {
      return await awaitWithSignal(active.promise, signal, () => {
        waiting = false;
        if (--active.subscribers > 0) return;
        active.controller.abort();
        // A caller arriving before the aborted load settles starts afresh
        // rather than inheriting the cancellation.
        if (this.entries.get(key) === active) this.entries.delete(key);
      });
    } finally {
      if (waiting) active.subscribers--;
    }
  }

  has(key: string): boolean {
    return this.entries.has(key);
  }
}
