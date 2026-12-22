import { eq, and } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { invalidateLibrarySeriesListings } from "./librarySeriesListings.js";

import { isTableRow } from "../db/tableInfo.js";
import { parseJsonRecord } from "../contracts/guards.js";

export function matchSnapshot(connectionKey: string, seriesId: number) {
  const db = getDb();
  const choices = schema.seriesPlainTitleChoices;
  const match =
    db
      .select()
      .from(schema.seriesMatches)
      .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
      .get() ?? null;
  const chosenAt =
    db
      .select({ chosenAt: choices.chosenAt })
      .from(choices)
      .where(
        and(
          eq(choices.connectionKey, connectionKey),
          eq(choices.seriesId, seriesId)
        )
      )
      .get()?.chosenAt ?? null;
  return JSON.stringify({ match, chosenAt });
}

export function previousMatch(json: string, seriesId: number) {
  const value = parseJsonRecord(json);
  if (!value) throw new Error("Missing match history");
  const { match, chosenAt } = value;
  if (
    (match !== null &&
      (!isTableRow(schema.seriesMatches, match) ||
        match.kavitaSeriesId !== seriesId)) ||
    (chosenAt !== null && typeof chosenAt !== "string")
  )
    throw new Error("Invalid match history");
  return { match, chosenAt };
}

export function restoreMatchSnapshot(
  connectionKey: string,
  seriesId: number,
  previous: ReturnType<typeof previousMatch>
) {
  const db = getDb();
  db.delete(schema.seriesMatches)
    .where(eq(schema.seriesMatches.kavitaSeriesId, seriesId))
    .run();
  if (previous.match)
    db.insert(schema.seriesMatches).values(previous.match).run();
  const choices = schema.seriesPlainTitleChoices;
  db.delete(choices)
    .where(
      and(
        eq(choices.connectionKey, connectionKey),
        eq(choices.seriesId, seriesId)
      )
    )
    .run();
  if (previous.chosenAt !== null)
    db.insert(choices)
      .values({ connectionKey, seriesId, chosenAt: previous.chosenAt })
      .run();
  invalidateLibrarySeriesListings([seriesId]);
}

export function upsertMatch(r: {
  kavitaSeriesId: number;
  status: "unmatched" | "matched" | "failed";
  confirmed?: boolean;
  providerId: string | null;
  providerSeriesId: string | null;
  matchScore: number | null;
  metadataJson: string | null;
  errorMessage: string | null;
}): void {
  const existing = getDb()
    .select({
      confirmed: schema.seriesMatches.confirmed,
      providerId: schema.seriesMatches.providerId,
      providerSeriesId: schema.seriesMatches.providerSeriesId,
    })
    .from(schema.seriesMatches)
    .where(eq(schema.seriesMatches.kavitaSeriesId, r.kavitaSeriesId))
    .get();
  // Re-matching may select a different candidate; an approval belongs only to
  // the exact provider identity. Re-syncing that identity preserves it.
  const confirmed =
    r.confirmed ??
    Boolean(
      r.providerId &&
      r.providerSeriesId &&
      existing?.confirmed &&
      existing.providerId === r.providerId &&
      existing.providerSeriesId === r.providerSeriesId
    );
  getDb()
    .insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: r.kavitaSeriesId,
      status: r.status,
      providerId: r.providerId,
      providerSeriesId: r.providerSeriesId,
      matchScore: r.matchScore,
      confirmed,
      metadataJson: r.metadataJson,
      errorMessage: r.errorMessage,
      lastSyncedAt: new Date().toISOString(),
    })
    .onConflictDoUpdate({
      target: schema.seriesMatches.kavitaSeriesId,
      set: {
        status: r.status,
        providerId: r.providerId,
        providerSeriesId: r.providerSeriesId,
        matchScore: r.matchScore,
        confirmed,
        metadataJson: r.metadataJson,
        errorMessage: r.errorMessage,
        lastSyncedAt: new Date().toISOString(),
      },
    })
    .run();
  invalidateLibrarySeriesListings([r.kavitaSeriesId]);
}

export function recordHistory(
  seriesId: number,
  title: string | null,
  action: string,
  details: unknown
): void {
  getDb()
    .insert(schema.syncHistory)
    .values({
      kavitaSeriesId: seriesId,
      seriesTitle: title,
      action,
      detailsJson: JSON.stringify(details),
    })
    .run();
}
