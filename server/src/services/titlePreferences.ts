/**
 * The per-series plain-title choice: set when the curator applies a provider
 * title without the series' Edition Label, cleared when they apply a labelled
 * one. Every later provider-title write reads it (see services/titleChoices).
 */
import { and, eq } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { currentConnectionKey } from "./settings.js";

const table = schema.seriesPlainTitleChoices;
const forSeries = (seriesId: number) =>
  and(
    eq(table.connectionKey, currentConnectionKey()),
    eq(table.seriesId, seriesId)
  );

/** Whether the curator last applied a plain title to this series. */
export function hasPlainTitleChoice(seriesId: number): boolean {
  return Boolean(getDb().select().from(table).where(forSeries(seriesId)).get());
}

export function rememberPlainTitleChoice(
  seriesId: number,
  plain: boolean
): void {
  if (!plain) {
    getDb().delete(table).where(forSeries(seriesId)).run();
    return;
  }
  getDb()
    .insert(table)
    .values({
      connectionKey: currentConnectionKey(),
      seriesId,
      chosenAt: new Date().toISOString(),
    })
    .onConflictDoNothing()
    .run();
}
