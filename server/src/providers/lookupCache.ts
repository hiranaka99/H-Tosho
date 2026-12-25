/**
 * Short-lived bounded LRU TTL cache with inflight deduplication for upstream
 * reads from Metadata Providers (search and series metadata) and Doujin
 * Providers (E-Hentai tag suggestions).
 *
 * - Bounded by `maxEntries` (Map insertion order = LRU order).
 * - Concurrent identical reads share one upstream request while each caller
 *   observes its own `AbortSignal`; the shared upstream request aborts only if
 *   every subscriber cancels, and a later caller then starts a fresh read.
 * - `bypassCache: true` skips cached and inflight reads so scheduled refreshes
 *   always observe fresh upstream data, then updates the cache with the fresh
 *   result.
 * - Errors are never cached.
 */

interface CacheEntry<V> {
  at: number;
  value: V;
}

interface InflightEntry<V> {
  promise: Promise<V>;
  controller: AbortController;
  subscribers: number;
}

function abortError(reason: unknown): Error {
  if (reason instanceof Error) return reason;
  return new Error(typeof reason === "string" && reason ? reason : "Aborted");
}

/** Await `promise`, or reject as soon as `signal` aborts (calling `onAbort`
 *  first); the promise itself keeps running for its other awaiters. */
export function awaitWithSignal<V>(
  promise: Promise<V>,
  signal: AbortSignal | undefined,
  onAbort: () => void = () => undefined
): Promise<V> {
  if (!signal) return promise;
  if (signal.aborted) {
    onAbort();
    return Promise.reject(abortError(signal.reason));
  }
  return new Promise<V>((resolve, reject) => {
    const handleAbort = () => {
      onAbort();
      reject(abortError(signal.reason));
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    void promise
      .then((value) => {
        signal.removeEventListener("abort", handleAbort);
        resolve(value);
        return undefined;
      })
      .catch((err: unknown) => {
        signal.removeEventListener("abort", handleAbort);
        reject(err instanceof Error ? err : new Error("Request failed"));
      });
  });
}

export class ProviderLookupCache<V> {
  private readonly entries = new Map<string, CacheEntry<V>>();
  private readonly inflight = new Map<string, InflightEntry<V>>();
  private readonly options: {
    ttlMs: number;
    maxEntries: number;
  };

  constructor(options: { ttlMs: number; maxEntries: number }) {
    this.options = options;
  }

  private read(key: string): V | undefined {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    this.entries.delete(key);
    if (Date.now() - hit.at >= this.options.ttlMs) return undefined;
    this.entries.set(key, hit);
    return structuredClone(hit.value);
  }

  private write(key: string, value: V): void {
    this.entries.delete(key);
    while (this.entries.size >= this.options.maxEntries) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, { at: Date.now(), value: structuredClone(value) });
  }

  async getOrLoad(
    key: string,
    load: (signal?: AbortSignal) => Promise<V>,
    opts?: { signal?: AbortSignal; bypassCache?: boolean }
  ): Promise<V> {
    opts?.signal?.throwIfAborted();
    if (opts?.bypassCache) {
      const fresh = await load(opts.signal);
      this.write(key, fresh);
      return structuredClone(fresh);
    }
    const cached = this.read(key);
    if (cached !== undefined) return cached;

    let entry = this.inflight.get(key);
    if (!entry) {
      const controller = new AbortController();
      const promise = load(controller.signal).then((value) => {
        this.write(key, value);
        return value;
      });
      entry = { promise, controller, subscribers: 0 };
      const tracked = entry;
      this.inflight.set(key, tracked);
      // Clean up after settlement; attach a noop rejection handler so an
      // all-aborted upstream rejection never triggers unhandledRejection.
      void promise
        .catch(() => undefined)
        .finally(() => {
          if (this.inflight.get(key) === tracked) this.inflight.delete(key);
        });
    }

    const active = entry;
    active.subscribers++;
    let decremented = false;
    const release = () => {
      if (decremented) return;
      decremented = true;
      active.subscribers--;
      if (active.subscribers > 0) return;
      active.controller.abort();
      // A caller arriving before the aborted load settles starts afresh
      // rather than inheriting the cancellation.
      if (this.inflight.get(key) === active) this.inflight.delete(key);
    };
    try {
      const result = await awaitWithSignal(active.promise, opts?.signal, () => {
        release();
      });
      return structuredClone(result);
    } finally {
      if (!decremented) {
        decremented = true;
        active.subscribers--;
      }
    }
  }

  /** Whether `getOrLoad(key)` would answer without starting a new load:
   * a fresh entry or a read already in flight. */
  has(key: string): boolean {
    const hit = this.entries.get(key);
    return (
      (hit !== undefined && Date.now() - hit.at < this.options.ttlMs) ||
      this.inflight.has(key)
    );
  }

  set(key: string, value: V): void {
    this.write(key, value);
  }

  clear(): void {
    this.entries.clear();
  }
}
