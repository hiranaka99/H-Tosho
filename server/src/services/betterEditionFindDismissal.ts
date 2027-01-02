/**
 * Dismissing stored Better Edition finds and restoring them. Part of the
 * Better Edition Search module: callers reach these functions through
 * `betterEditionSearch.ts`, which lists the finds in their two views.
 */
import { and, eq, inArray } from "drizzle-orm";
import type { BetterEditionFindRef } from "../contracts/betterEditionSearch.js";
import { galleryKey } from "../contracts/doujinProviders/index.js";
import { getDb, schema } from "../db/index.js";
import { batches } from "../lib/collections.js";
import { invalidateBetterEditionFinds } from "./betterEditionFindsCache.js";
import { currentConnectionKey } from "./settings.js";

const table = schema.betterEditionFinds;

/**
 * Move stored finds between the two views. Dismissal is the time kept on the
 * find's own row, which a later search updates without touching, so a
 * dismissed find stays dismissed however often it is found again. Returns how
 * many of the named galleries are stored finds on the current Kavita server.
 */
function setDismissed(
  finds: readonly BetterEditionFindRef[],
  dismissed: boolean
): number {
  if (!finds.length) return 0;
  const db = getDb();
  const connectionKey = currentConnectionKey();
  const dismissedAt = dismissed ? new Date().toISOString() : null;
  const idsBySource = new Map<BetterEditionFindRef["source"], Set<string>>();
  for (const find of finds) {
    let ids = idsBySource.get(find.source);
    if (!ids) {
      ids = new Set();
      idsBySource.set(find.source, ids);
    }
    ids.add(find.galleryId);
  }
  const { stored, changed } = db.transaction((tx) => {
    const matched = new Map<
      string,
      { id: number; dismissedAt: string | null }
    >();
    for (const [source, galleryIds] of idsBySource) {
      for (const batch of batches([...galleryIds])) {
        const rows = tx
          .select({
            id: table.id,
            source: table.source,
            galleryId: table.galleryId,
            dismissedAt: table.dismissedAt,
          })
          .from(table)
          .where(
            and(
              eq(table.connectionKey, connectionKey),
              eq(table.source, source),
              inArray(table.galleryId, batch)
            )
          )
          .all();
        for (const row of rows)
          matched.set(galleryKey(row.source, row.galleryId), {
            id: row.id,
            dismissedAt: row.dismissedAt,
          });
      }
    }
    let storedCount = 0;
    const toUpdate = new Set<number>();
    for (const find of finds) {
      const row = matched.get(galleryKey(find.source, find.galleryId));
      if (!row) continue;
      storedCount++;
      // Dismissing again keeps the first dismissal's time, and its place in the list.
      if (dismissed === (row.dismissedAt !== null)) continue;
      toUpdate.add(row.id);
    }
    for (const batch of batches([...toUpdate]))
      tx.update(table)
        .set({ dismissedAt })
        .where(inArray(table.id, batch))
        .run();
    return { stored: storedCount, changed: toUpdate.size > 0 };
  });
  // Both views and Home's count change only when at least one find moved.
  if (changed) invalidateBetterEditionFinds();
  return stored;
}

/** Move finds from the waiting list to the dismissed ones. */
export function dismissBetterEditionFinds(
  finds: readonly BetterEditionFindRef[]
): number {
  return setDismissed(finds, true);
}

/** Restore dismissed finds to the waiting list. */
export function restoreBetterEditionFinds(
  finds: readonly BetterEditionFindRef[]
): number {
  return setDismissed(finds, false);
}
