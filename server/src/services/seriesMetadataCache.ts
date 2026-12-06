import { and, eq, inArray, isNotNull } from "drizzle-orm";
import { isStringArray, parseJson } from "../contracts/guards.js";
import { getDb, schema } from "../db/index.js";
import type { KavitaSeriesMetadataDto } from "../kavita/types.js";
import { kavitaConnectionKey } from "./kavitaState.js";
import { getKavitaConnection, onSettingChange } from "./settings.js";

export type CachedKavitaMetadata = Pick<
  KavitaSeriesMetadataDto,
  "pencillers" | "inkers" | "writers"
> &
  Partial<
    Pick<KavitaSeriesMetadataDto, "tags" | "genres" | "language" | "webLinks">
  >;

const MAX_CACHE_ENTRIES = 50_000;
const fullMetaCache = new Map<
  number,
  { at: number; meta: CachedKavitaMetadata }
>();

onSettingChange("kavita-connection", () => {
  fullMetaCache.clear();
});

export function setCachedSeriesMetadataForSignals(
  id: number,
  meta: CachedKavitaMetadata,
  at = Date.now()
): void {
  fullMetaCache.delete(id);
  fullMetaCache.set(id, { at, meta });
  while (fullMetaCache.size > MAX_CACHE_ENTRIES) {
    const oldest = fullMetaCache.keys().next().value;
    if (oldest === undefined) break;
    fullMetaCache.delete(oldest);
  }
}

export function getCachedSeriesMetadataForSignals(
  seriesId: number,
  maxAgeMs: number
): CachedKavitaMetadata | null {
  const hit = fullMetaCache.get(seriesId);
  if (!hit || Date.now() - hit.at >= maxAgeMs) return null;
  fullMetaCache.delete(seriesId);
  fullMetaCache.set(seriesId, hit);
  return hit.meta;
}

export function clearCachedSeriesMetadataForSignals(seriesId: number): void {
  fullMetaCache.delete(seriesId);
}

/** Genre titles as recommendation taste signals read them. */
export function signalGenres(
  meta: Pick<Partial<KavitaSeriesMetadataDto>, "genres"> | undefined
): string[] {
  return (meta?.genres ?? [])
    .map((genre) => genre.title?.trim() ?? "")
    .filter(Boolean);
}

/** One series' saved search metadata, complete enough to build a taste signal from. */
export interface SavedSignalMetadata {
  artists: string[];
  /** Tag titles, without genres. */
  tags: string[];
  genres: string[];
  webLinks: string | null;
}

/** SQLite's bound-variable limit is far above this; it keeps statements small. */
const ID_CHUNK = 400;

/**
 * Saved Kavita series search metadata for the current connection, for
 * recommendation taste signals. Rows saved before genres were kept are left
 * out, as are malformed ones, so those series are read from Kavita instead.
 */
export function loadSavedSignalMetadata(
  seriesIds: number[]
): Map<number, SavedSignalMetadata> {
  const out = new Map<number, SavedSignalMetadata>();
  if (seriesIds.length === 0) return out;
  const table = schema.seriesSearchMetadata;
  const connectionKey = kavitaConnectionKey(getKavitaConnection().baseUrl);
  const db = getDb();
  for (let i = 0; i < seriesIds.length; i += ID_CHUNK) {
    const rows = db
      .select()
      .from(table)
      .where(
        and(
          eq(table.connectionKey, connectionKey),
          inArray(table.seriesId, seriesIds.slice(i, i + ID_CHUNK)),
          isNotNull(table.genresJson)
        )
      )
      .all();
    for (const row of rows) {
      const artists = parseJson(row.artistsJson);
      const tags = row.tagsJson === null ? [] : parseJson(row.tagsJson);
      const genres = parseJson(row.genresJson);
      if (
        isStringArray(artists) &&
        isStringArray(tags) &&
        isStringArray(genres)
      )
        out.set(row.seriesId, {
          artists,
          tags,
          genres,
          webLinks: row.webLinks,
        });
    }
  }
  return out;
}
