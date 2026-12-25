/**
 * A small in-memory cache, such as for paged searches: entries expire after a
 * fixed time, at most `maxEntries` are kept, and, when `trim` is called, the
 * least recently used entries are dropped once their combined weight passes
 * `maxWeight`. Map order is the recency order (least recently used first).
 */
export class BoundedTtlCache<V> {
  private readonly entries = new Map<string, { expiresAt: number; value: V }>();
  private readonly options: {
    ttlMs: number;
    maxEntries: number;
    /** Only `trim` reads these two. */
    maxWeight?: number;
    /** An entry's share of `maxWeight` (e.g. the rows it retains). */
    weight?: (value: V) => number;
  };

  constructor(options: {
    ttlMs: number;
    maxEntries: number;
    maxWeight?: number;
    weight?: (value: V) => number;
  }) {
    this.options = options;
  }

  /** The fresh value for `key`, now the most recently used; expired values
   *  are dropped. */
  get(key: string): V | undefined {
    const entry = this.entries.get(key);
    this.entries.delete(key);
    if (!entry || entry.expiresAt <= Date.now()) return undefined;
    this.entries.set(key, entry);
    return entry.value;
  }

  /** Store `value` as the most recently used entry, first dropping the least
   *  recently used ones to stay within `maxEntries`. */
  set(key: string, value: V): void {
    this.entries.delete(key);
    for (const oldest of this.entries.keys()) {
      if (this.entries.size < this.options.maxEntries) break;
      this.entries.delete(oldest);
    }
    this.entries.set(key, {
      expiresAt: Date.now() + this.options.ttlMs,
      value,
    });
  }

  /** Drop `key`; with `value`, only while it still holds that value. */
  delete(key: string, value?: V): void {
    if (value === undefined || this.entries.get(key)?.value === value)
      this.entries.delete(key);
  }

  /** Drop every entry whose value `matches`. */
  deleteWhere(matches: (value: V) => boolean): void {
    for (const [key, { value }] of this.entries)
      if (matches(value)) this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  /** Re-weigh after values grew: drop the least recently used entries other
   *  than `keep` while the combined weight passes `maxWeight`. */
  trim(keep: V): void {
    const { weight, maxWeight } = this.options;
    if (!weight || maxWeight === undefined) return;
    let total = 0;
    for (const { value } of this.entries.values()) total += weight(value);
    for (const [key, { value }] of this.entries) {
      if (total <= maxWeight) break;
      if (value === keep) continue;
      this.entries.delete(key);
      total -= weight(value);
    }
  }
}
