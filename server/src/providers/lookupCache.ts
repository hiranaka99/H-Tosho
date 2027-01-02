/**
 * Short-lived bounded LRU TTL cache with inflight deduplication for upstream
 * reads from Metadata Providers (search and series metadata) and Doujin
 * Providers (Hitomi and E-Hentai tag suggestions).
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

import { BoundedTtlCache } from "../lib/boundedTtlCache.js";
import { AbortableSingleflight } from "../lib/singleflight.js";

export class ProviderLookupCache<V> {
  private readonly cache: BoundedTtlCache<V>;
  private readonly inflight = new AbortableSingleflight<V>();

  constructor(options: { ttlMs: number; maxEntries: number }) {
    this.cache = new BoundedTtlCache<V>(options);
  }

  private read(key: string): V | undefined {
    const hit = this.cache.get(key);
    return hit === undefined ? undefined : structuredClone(hit);
  }

  private write(key: string, value: V): void {
    this.cache.set(key, structuredClone(value));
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

    const result = await this.inflight.run(
      key,
      async (signal) => {
        const value = await load(signal);
        this.write(key, value);
        return value;
      },
      opts?.signal
    );
    return structuredClone(result);
  }

  /** Whether `getOrLoad(key)` would answer without starting a new load:
   * a fresh entry or a read already in flight. */
  has(key: string): boolean {
    return this.cache.has(key) || this.inflight.has(key);
  }

  clear(): void {
    this.cache.clear();
  }
}
