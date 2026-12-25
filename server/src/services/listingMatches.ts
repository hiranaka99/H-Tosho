import { inArray } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { batches } from "../lib/collections.js";

export const matchColumns = {
  kavitaSeriesId: schema.seriesMatches.kavitaSeriesId,
  status: schema.seriesMatches.status,
  providerId: schema.seriesMatches.providerId,
  providerSeriesId: schema.seriesMatches.providerSeriesId,
  matchScore: schema.seriesMatches.matchScore,
  confirmed: schema.seriesMatches.confirmed,
  lastSyncedAt: schema.seriesMatches.lastSyncedAt,
  errorMessage: schema.seriesMatches.errorMessage,
};

interface MatchMeta {
  artists: string[];
  tags: string[];
}

const stringList = (values: unknown): string[] =>
  Array.isArray(values)
    ? values.filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0
      )
    : [];

function parseMatchMeta(metadataJson: string | null): MatchMeta {
  if (!metadataJson) return { artists: [], tags: [] };
  try {
    const raw = JSON.parse(metadataJson) as unknown;
    if (raw && typeof raw === "object") {
      const meta = raw as { artists?: unknown; tags?: unknown };
      return { artists: stringList(meta.artists), tags: stringList(meta.tags) };
    }
  } catch {
    /* ignore malformed metadata */
  }
  return { artists: [], tags: [] };
}

/** The artists and tags of the matched series, by series id. */
export function listingMatchMetadata(
  seriesIds: number[]
): Map<number, MatchMeta> {
  const { kavitaSeriesId, metadataJson } = schema.seriesMatches;
  return new Map(
    batches(seriesIds).flatMap((batch) =>
      getDb()
        .select({ kavitaSeriesId, metadataJson })
        .from(schema.seriesMatches)
        .where(inArray(kavitaSeriesId, batch))
        .all()
        .map((row) => [row.kavitaSeriesId, parseMatchMeta(row.metadataJson)])
    )
  );
}
