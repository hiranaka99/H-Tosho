/**
 * Dismissing stored Better Edition finds and restoring them. Part of the
 * Better Edition Search module: callers reach these functions through
 * `betterEditionSearch.ts`, which lists the finds in their two views.
 */
import { and, eq } from "drizzle-orm";
import type { BetterEditionFindRef } from "../contracts/betterEditionSearch.js";
import { getDb, schema } from "../db/index.js";
import { invalidateBetterEditionFinds } from "./betterEditionFindsCache.js";
import { kavitaConnectionKey } from "./kavitaState.js";
import { getKavitaConnection } from "./settings.js";

const table = schema.betterEditionFinds;
const connection = () => kavitaConnectionKey(getKavitaConnection().baseUrl);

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
  const db = getDb();
  const dismissedAt = dismissed ? new Date().toISOString() : null;
  // Both views and Home's count change with the finds moved.
  invalidateBetterEditionFinds();
  return db.transaction((tx) => {
    let stored = 0;
    for (const find of finds) {
      const row = tx
        .select({ id: table.id, dismissedAt: table.dismissedAt })
        .from(table)
        .where(
          and(
            eq(table.connectionKey, connection()),
            eq(table.source, find.source),
            eq(table.galleryId, find.galleryId)
          )
        )
        .get();
      if (!row) continue;
      stored++;
      // Dismissing again keeps the first dismissal's time, and its place in the list.
      if (dismissed === (row.dismissedAt !== null)) continue;
      tx.update(table).set({ dismissedAt }).where(eq(table.id, row.id)).run();
    }
    return stored;
  });
}

/**
 * Dismiss finds: they leave the waiting list and are listed as dismissed.
 * Returns how many of the named galleries are stored finds; naming one that is
 * already dismissed changes nothing.
 */
export function dismissBetterEditionFinds(
  finds: readonly BetterEditionFindRef[]
): number {
  return setDismissed(finds, true);
}

/** Restore dismissed finds to the waiting list. Returns how many of the named galleries are stored finds. */
export function restoreBetterEditionFinds(
  finds: readonly BetterEditionFindRef[]
): number {
  return setDismissed(finds, false);
}
