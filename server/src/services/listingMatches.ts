import { inArray } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { seriesRevision } from "../db/revisions.js";
import { onSettingChange } from "./settings.js";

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
const MATCH_META_CACHE_MAX = 50_000;
const matchMetaCache = new Map<number, { stamp: number; meta: MatchMeta }>();
onSettingChange("kavita-connection", () => matchMetaCache.clear());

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

function rememberMatchMeta(
  seriesId: number,
  entry: { stamp: number; meta: MatchMeta }
): void {
  matchMetaCache.delete(seriesId);
  matchMetaCache.set(seriesId, entry);
  while (matchMetaCache.size > MATCH_META_CACHE_MAX) {
    const oldest = matchMetaCache.keys().next().value;
    if (oldest === undefined) break;
    matchMetaCache.delete(oldest);
  }
}

/** Shelves and Review Queue share parsed metadata. A row revision also
 * catches writes in the same millisecond and reused ids after deletion. */
export function listingMatchMetadata(
  seriesIds: number[]
): Map<number, MatchMeta> {
  const db = getDb();
  const result = new Map<number, MatchMeta>();
  const misses: { seriesId: number; stamp: number }[] = [];
  for (const seriesId of seriesIds) {
    const stamp = seriesRevision(seriesId);
    const cached = matchMetaCache.get(seriesId);
    if (cached?.stamp === stamp) {
      rememberMatchMeta(seriesId, cached);
      result.set(seriesId, cached.meta);
    } else misses.push({ seriesId, stamp });
  }
  // Only changed or unseen rows load their metadata blob (same synchronous read, so no write can interleave).
  for (let i = 0; i < misses.length; i += 400) {
    const batch = misses.slice(i, i + 400);
    const blobs = new Map(
      db
        .select({
          kavitaSeriesId: schema.seriesMatches.kavitaSeriesId,
          metadataJson: schema.seriesMatches.metadataJson,
        })
        .from(schema.seriesMatches)
        .where(
          inArray(
            schema.seriesMatches.kavitaSeriesId,
            batch.map((miss) => miss.seriesId)
          )
        )
        .all()
        .map((row) => [row.kavitaSeriesId, row.metadataJson])
    );
    for (const { seriesId, stamp } of batch) {
      const meta = parseMatchMeta(blobs.get(seriesId) ?? null);
      rememberMatchMeta(seriesId, { stamp, meta });
      result.set(seriesId, meta);
    }
  }
  return result;
}
