import { deleteOldest } from "./collections.js";

/**
 * A small in-memory cache, such as for paged searches or cover bytes. Entries
 * expire after `ttlMs`, and the least recently used ones are dropped to stay
 * within `maxEntries` and a combined weight of `maxWeight`; each limit is
 * optional. Map order is the recency order (least recently used first).
 */
export class BoundedTtlCache<V> {
  private readonly entries = new Map<string, { expiresAt: number; value: V }>();
  private readonly options: {
    ttlMs?: number;
    maxEntries?: number;
    maxWeight?: number;
    /** An entry's share of `maxWeight` (e.g. the rows it retains). */
    weight?: (value: V) => number;
  };

  constructor(options: BoundedTtlCache<V>["options"]) {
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

  /** Store `value` as the most recently used entry; one over `maxWeight` by
   *  itself is not kept. */
  set(key: string, value: V): void {
    const {
      ttlMs = Infinity,
      maxEntries = Infinity,
      maxWeight = Infinity,
      weight,
    } = this.options;
    this.entries.delete(key);
    if (weight && weight(value) > maxWeight) return;
    while (this.entries.size >= maxEntries) deleteOldest(this.entries);
    this.entries.set(key, { expiresAt: Date.now() + ttlMs, value });
    this.trim(value);
  }

  /** Drop `key`; with `value`, only while it still holds that value. */
  delete(key: string, value?: V): void {
    if (value === undefined || this.entries.get(key)?.value === value)
      this.entries.delete(key);
  }

  /** Whether `key` holds a fresh entry, without changing recency order. */
  has(key: string): boolean {
    const entry = this.entries.get(key);
    return entry !== undefined && entry.expiresAt > Date.now();
  }

  /** Drop every entry whose value/key `matches`. */
  deleteWhere(matches: (value: V, key: string) => boolean): void {
    for (const [key, { value }] of this.entries)
      if (matches(value, key)) this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  /** Re-weigh, as after a value grew: drop the least recently used entries other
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
