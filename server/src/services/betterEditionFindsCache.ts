/**
 * The brief cache of the Better Edition finds lists, one per Kavita server and
 * view: Home's waiting count and every page read the same list, and a page turn
 * does not look up every archive again. `invalidateBetterEditionFinds()` clears
 * it; the download queue has many writers, so its revision is compared instead.
 * `docs/architecture.md` (Listing rules) names what clears it.
 */
import type { BetterEditionFind } from "../contracts/betterEditionSearch.js";
import { topicRevision } from "../db/revisions.js";
import { onSettingChange } from "./settings.js";

/** How long a computed list is reused. Tests shorten it. */
export const betterEditionFindsCache = { ttlMs: 60_000 };

interface Entry {
  list: Promise<BetterEditionFind[]>;
  /** Epoch milliseconds after which the list is worked out again; open while it is being worked out. */
  expiresAt: number;
}

const entries = new Map<string, Entry>();
/** The revision of the download queue (`duplicateTasks.ts`) the entries were worked out from. */
let downloadsRevision = 0;

/**
 * Something the lists depend on changed: work every list out again. A list
 * being worked out now is still handed to those already waiting for it, but
 * never kept.
 */
export function invalidateBetterEditionFinds(): void {
  entries.clear();
}

onSettingChange("kavita-connection", invalidateBetterEditionFinds);

/**
 * The list cached under `key` (the Kavita server and the view), or the one
 * `compute()` works out, shared with every request that asks meanwhile.
 */
export function cachedBetterEditionFinds(
  key: string,
  compute: () => Promise<BetterEditionFind[]>
): Promise<BetterEditionFind[]> {
  const revision = topicRevision("module:duplicate_tasks");
  if (revision !== downloadsRevision) {
    invalidateBetterEditionFinds();
    downloadsRevision = revision;
  }
  const cached = entries.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.list;
  const entry: Entry = { list: compute(), expiresAt: Infinity };
  entries.set(key, entry);
  // Only the entry still in the cache is kept: one cleared while its list
  // was being worked out may hold what was true before the change.
  const settle = (keep: boolean) => {
    if (entries.get(key) !== entry) return;
    entry.expiresAt = Date.now() + betterEditionFindsCache.ttlMs;
    if (!keep || betterEditionFindsCache.ttlMs <= 0) entries.delete(key);
  };
  entry.list.then(
    () => settle(true),
    () => settle(false)
  );
  return entry.list;
}
