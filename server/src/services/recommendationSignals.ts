import { KavitaClient } from "../kavita/client.js";
import type { KavitaSeries } from "../kavita/types.js";
import { mapLimit } from "../lib/http.js";
import { getCachedSeriesMetadataForSignals } from "./seriesMetadataCache.js";
import {
  beginSignalMetadataBatch,
  loadSavedSignalMetadata,
  onSeriesArtistsInvalidated,
  type SavedSignalMetadata,
} from "./seriesArtists.js";
import {
  getKavitaConnection,
  getRecommendationSettings,
  onSettingChange,
} from "./settings.js";

export interface KavitaSeriesSignal {
  id?: number;
  libraryId?: number;
  name: string;
  tags: string[];
  /** Genres reported separately by Kavita (kept distinct from ComicInfo/custom tags). */
  genres?: string[];
  artists: string[];
  language?: string | null;
  webLinks?: string | null;
  pages?: number;
  pagesRead?: number;
  totalReads?: number;
  userRating?: number;
  hasUserRated?: boolean;
  created?: string;
  lastAdded?: string;
}

const SERIES_LIMIT = 600;
const TTL_MS = 30 * 60_000;
let connectionKey = "";
let listing: {
  at: number;
  series: KavitaSeries[];
  excludedLibraryPaths: string[];
} | null = null;
const metadata = new Map<number, { at: number; signal: KavitaSeriesSignal }>();
/** Series edited since the listing was read; re-read individually instead of re-listing every library. */
const staleListingSeries = new Set<number>();
const listeners = new Set<() => void>();

export function getExcludedKavitaLibraryPaths(): string[] {
  return listing?.excludedLibraryPaths ?? [];
}

export function onRecommendationSeriesChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export { invalidateSeriesArtists as invalidateRecommendationSeries } from "./seriesArtists.js";

onSeriesArtistsInvalidated((seriesId) => {
  metadata.delete(seriesId);
  // One series' sync can rename it, but leaves the rest of the listing valid.
  if (listing) staleListingSeries.add(seriesId);
  for (const listener of listeners) listener();
});

export function clearRecommendationSignals(): void {
  listing = null;
  staleListingSeries.clear();
}

onSettingChange("kavita-connection", () => {
  connectionKey = "";
  listing = null;
  staleListingSeries.clear();
  metadata.clear();
});

/** Re-read edited series in place; any failure falls back to a full re-list. */
async function refreshStaleListingSeries(client: KavitaClient): Promise<void> {
  if (!listing || staleListingSeries.size === 0) return;
  const current = listing;
  const ids = [...staleListingSeries];
  staleListingSeries.clear();
  const positions = new Map(
    current.series.map((series, index) => [series.id, index])
  );
  const sampled = ids.filter((id) => positions.has(id));
  try {
    const fresh = await mapLimit(sampled, 4, (id) => client.getSeriesById(id));
    if (listing !== current) return;
    for (const series of fresh) {
      const index = positions.get(series.id);
      if (index !== undefined) current.series[index] = series;
    }
  } catch {
    if (listing === current) listing = null;
  }
}

/** Round-robin sampling prevents the first large library starving later libraries. */
export function balancedSeries(
  libraries: KavitaSeries[][],
  limit = SERIES_LIMIT
): KavitaSeries[] {
  const result: KavitaSeries[] = [];
  const seen = new Set<number>();
  for (let offset = 0; result.length < limit; offset++) {
    let found = false;
    for (const library of libraries) {
      const series = library[offset];
      if (!series) continue;
      found = true;
      if (!seen.has(series.id)) {
        seen.add(series.id);
        result.push(series);
        if (result.length === limit) break;
      }
    }
    if (!found) break;
  }
  return result;
}

/** Once the listing is ready local downloads can honor excluded library paths
 * while the slower series metadata requests continue in parallel. */
export async function startKavitaSignals(): Promise<{
  signals: Promise<KavitaSeriesSignal[]>;
}> {
  const conn = getKavitaConnection();
  if (!conn.baseUrl || !conn.apiKey) return { signals: Promise.resolve([]) };
  const excluded = new Set(getRecommendationSettings().excludedLibraryIds);
  const key = JSON.stringify([
    conn.baseUrl,
    conn.apiKey,
    [...excluded].toSorted((a, b) => a - b),
  ]);
  if (connectionKey !== key) {
    connectionKey = key;
    listing = null;
  }
  const client = new KavitaClient(conn.baseUrl, conn.apiKey);
  await refreshStaleListingSeries(client);
  if (connectionKey !== key) return { signals: Promise.resolve([]) };
  if (!listing || Date.now() - listing.at >= TTL_MS) {
    staleListingSeries.clear();
    try {
      const allLibraries = await client.getLibraries();
      const libraries = allLibraries.filter(
        (library) => !excluded.has(library.id)
      );
      const excludedLibraryPaths = allLibraries
        .filter((library) => excluded.has(library.id))
        .flatMap(
          (library) => library.paths ?? (library.path ? [library.path] : [])
        );
      let failed = false;
      const lists = await mapLimit(libraries, 4, async (library) => {
        try {
          return await client.getSeries(library.id);
        } catch {
          failed = true;
          return [];
        }
      });
      const series = balancedSeries(lists);
      if (connectionKey !== key) return { signals: Promise.resolve([]) };
      listing = { at: failed ? 0 : Date.now(), series, excludedLibraryPaths };
      const retained = new Set(series.map((item) => item.id));
      for (const id of metadata.keys())
        if (!retained.has(id)) metadata.delete(id);
    } catch (error) {
      console.warn("[recommendations] Kavita library scan skipped:", error);
      return { signals: Promise.resolve([]) };
    }
  }
  return { signals: readSignals(client, listing.series) };
}

export async function buildKavitaSignals(): Promise<KavitaSeriesSignal[]> {
  return (await startKavitaSignals()).signals;
}

const remembered = (series: KavitaSeries) => {
  const cached = metadata.get(series.id);
  return cached &&
    Date.now() - cached.at < TTL_MS &&
    cached.signal.name === series.name
    ? cached
    : undefined;
};

async function readSignals(
  client: KavitaClient,
  sample: KavitaSeries[]
): Promise<KavitaSeriesSignal[]> {
  // Start from the series search metadata saved by library browsing, so a
  // restart or an expired signal does not read every series from Kavita again.
  const saved = loadSavedSignalMetadata(
    sample
      .filter(
        (series) =>
          !remembered(series) &&
          !getCachedSeriesMetadataForSignals(series.id, TTL_MS)
      )
      .map((series) => series.id)
  );
  const batch = beginSignalMetadataBatch(client);
  const signals = await mapLimit(sample, 8, async (series) => {
    const engagement = {
      id: series.id,
      libraryId: series.libraryId,
      pages: series.pages,
      pagesRead: series.pagesRead,
      totalReads: series.totalReads,
      userRating: series.userRating,
      hasUserRated: series.hasUserRated,
      created: series.created,
      lastAdded: series.lastAdded,
    };
    const fresh = remembered(series);
    if (fresh) return { ...fresh.signal, ...engagement };
    const cached = metadata.get(series.id);
    try {
      const loaded:
        (SavedSignalMetadata & { language?: string | null }) | null =
        saved.get(series.id) ??
        (await batch.read(
          series.id,
          getCachedSeriesMetadataForSignals(series.id, TTL_MS)
        ));
      if (!loaded)
        return {
          ...engagement,
          name: series.name,
          tags: [],
          genres: [],
          artists: [],
        };
      const signal: KavitaSeriesSignal = {
        ...engagement,
        name: series.name,
        tags: [...loaded.genres, ...loaded.tags],
        genres: loaded.genres,
        artists: loaded.artists,
        language: loaded.language ?? null,
        webLinks: loaded.webLinks,
      };
      // As fresh as the Kavita read behind the row, not the seeding.
      metadata.set(series.id, { at: loaded.readAt, signal });
      return signal;
    } catch {
      return cached?.signal
        ? { ...cached.signal, ...engagement }
        : {
            ...engagement,
            name: series.name,
            tags: [],
            genres: [],
            artists: [],
          };
    }
  });
  batch.persist();
  return signals;
}
