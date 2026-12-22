import type { KavitaClient } from "../kavita/client.js";
import { and, eq, sql } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { SCANNED_BEFORE_BASELINES } from "../db/upgradeBaselines.js";
import { currentMatchConnection } from "./matchSuggestions.js";

const { libraryBaselines, libraryBaselineSeries } = schema;

/** The series in a library's baseline, or null when no scan has seen the library yet. */
export function libraryBaseline(libraryId: number): Set<number> | null {
  const connectionKey = currentMatchConnection();
  const recorded = getDb()
    .select({ libraryId: libraryBaselines.libraryId })
    .from(libraryBaselines)
    .where(
      and(
        eq(libraryBaselines.connectionKey, connectionKey),
        eq(libraryBaselines.libraryId, libraryId)
      )
    )
    .get();
  if (!recorded) return null;
  return new Set(
    getDb()
      .select({ seriesId: libraryBaselineSeries.seriesId })
      .from(libraryBaselineSeries)
      .where(
        and(
          eq(libraryBaselineSeries.connectionKey, connectionKey),
          eq(libraryBaselineSeries.libraryId, libraryId)
        )
      )
      .all()
      .map((row) => row.seriesId)
  );
}

/**
 * Whether a scan already covered the library before baselines existed. That
 * scan gave every series it saw a match record, so one of the library's series
 * having a record from before it finished shows the library was there.
 */
export function scannedBeforeBaselines(seriesIds: Iterable<number>): boolean {
  const lastScan = getDb()
    .select({ finishedAt: libraryBaselines.recordedAt })
    .from(libraryBaselines)
    .where(
      and(
        eq(libraryBaselines.connectionKey, currentMatchConnection()),
        eq(libraryBaselines.libraryId, SCANNED_BEFORE_BASELINES)
      )
    )
    .get();
  if (!lastScan) return false;
  const covered = new Set(
    getDb()
      .select({ seriesId: schema.seriesMatches.kavitaSeriesId })
      .from(schema.seriesMatches)
      .where(
        sql`datetime(${schema.seriesMatches.createdAt}) <= datetime(${lastScan.finishedAt})`
      )
      .all()
      .map((row) => row.seriesId)
  );
  for (const id of seriesIds) if (covered.has(id)) return true;
  return false;
}

/** Make `seriesIds` the library's baseline, replacing an earlier one. */
export function recordLibraryBaseline(
  libraryId: number,
  seriesIds: Iterable<number>
): void {
  const connectionKey = currentMatchConnection();
  const recordedAt = new Date().toISOString();
  const rows = [...new Set(seriesIds)].map((seriesId) => ({
    connectionKey,
    libraryId,
    seriesId,
  }));
  getDb().transaction((tx) => {
    tx.insert(libraryBaselines)
      .values({ connectionKey, libraryId, recordedAt })
      .onConflictDoUpdate({
        target: [libraryBaselines.connectionKey, libraryBaselines.libraryId],
        set: { recordedAt },
      })
      .run();
    tx.delete(libraryBaselineSeries)
      .where(
        and(
          eq(libraryBaselineSeries.connectionKey, connectionKey),
          eq(libraryBaselineSeries.libraryId, libraryId)
        )
      )
      .run();
    for (let i = 0; i < rows.length; i += 500)
      tx.insert(libraryBaselineSeries)
        .values(rows.slice(i, i + 500))
        .run();
  });
}

/** Prepare before restoring, then add the series in the same transaction as
 * removing its match. A manual match can precede the library's first scan. */
export async function prepareBaselineAddition(
  client: KavitaClient,
  libraryId: number,
  seriesId: number
) {
  const connectionKey = currentMatchConnection();
  const recorded = getDb()
    .select({ id: libraryBaselines.libraryId })
    .from(libraryBaselines)
    .where(
      and(
        eq(libraryBaselines.connectionKey, connectionKey),
        eq(libraryBaselines.libraryId, libraryId)
      )
    )
    .get();
  const initial = recorded
    ? null
    : (await client.getSeries(libraryId)).map((s) => s.id);
  return () => {
    if (currentMatchConnection() !== connectionKey)
      throw new Error("Kavita connection changed during undo");
    if (initial)
      recordLibraryBaseline(
        libraryId,
        scannedBeforeBaselines(initial) ? [] : initial
      );
    getDb()
      .insert(libraryBaselineSeries)
      .values({ connectionKey, libraryId, seriesId })
      .onConflictDoNothing()
      .run();
  };
}
