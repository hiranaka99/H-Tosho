import { invalidateLibrarySeriesListings } from "./librarySeriesListings.js";
import { onSettingChange } from "./settings.js";

const COVER_CACHE_MAX_ENTRIES = 200;
const COVER_CACHE_MAX_BYTES = 32 * 1024 * 1024;
const VOLUME_SERIES_MAP_MAX = 20_000;

export interface CachedSeriesCover {
  seriesId: number;
  data: Buffer;
  contentType: string;
  etag: string;
}

export interface CachedVolumeCover {
  volumeId: number;
  data: Buffer;
  contentType: string;
  etag: string;
}

const seriesCoverCache = new Map<string, CachedSeriesCover>();
let seriesCoverCacheBytes = 0;
export const seriesCoverInflight = new Map<
  string,
  Promise<CachedSeriesCover>
>();

const volumeCoverCache = new Map<string, CachedVolumeCover>();
let volumeCoverCacheBytes = 0;
export const volumeCoverInflight = new Map<
  string,
  Promise<CachedVolumeCover | null>
>();
const volumeSeriesById = new Map<number, number>();

export function rememberVolumeSeries(volumeId: number, seriesId: number): void {
  volumeSeriesById.delete(volumeId);
  volumeSeriesById.set(volumeId, seriesId);
  while (volumeSeriesById.size > VOLUME_SERIES_MAP_MAX) {
    const oldest = volumeSeriesById.keys().next().value;
    if (oldest === undefined) break;
    volumeSeriesById.delete(oldest);
  }
}

function deleteSeriesCoverEntry(key: string): void {
  const existing = seriesCoverCache.get(key);
  if (!existing) return;
  seriesCoverCache.delete(key);
  seriesCoverCacheBytes -= existing.data.length;
}

function deleteVolumeCoverEntry(key: string): void {
  const existing = volumeCoverCache.get(key);
  if (!existing) return;
  volumeCoverCache.delete(key);
  volumeCoverCacheBytes -= existing.data.length;
}

export function getSeriesCoverEntry(
  key: string
): CachedSeriesCover | undefined {
  const entry = seriesCoverCache.get(key);
  if (!entry) return undefined;
  seriesCoverCache.delete(key);
  seriesCoverCache.set(key, entry);
  return entry;
}

export function setSeriesCoverEntry(
  key: string,
  entry: CachedSeriesCover
): void {
  deleteSeriesCoverEntry(key);
  if (entry.data.length > COVER_CACHE_MAX_BYTES) return;
  while (
    seriesCoverCache.size >= COVER_CACHE_MAX_ENTRIES ||
    (seriesCoverCacheBytes + entry.data.length > COVER_CACHE_MAX_BYTES &&
      seriesCoverCache.size > 0)
  ) {
    const oldest = seriesCoverCache.keys().next().value;
    if (oldest === undefined) break;
    deleteSeriesCoverEntry(oldest);
  }
  seriesCoverCache.set(key, entry);
  seriesCoverCacheBytes += entry.data.length;
}

export function getVolumeCoverEntry(
  key: string
): CachedVolumeCover | undefined {
  const entry = volumeCoverCache.get(key);
  if (!entry) return undefined;
  volumeCoverCache.delete(key);
  volumeCoverCache.set(key, entry);
  return entry;
}

export function setVolumeCoverEntry(
  key: string,
  entry: CachedVolumeCover
): void {
  deleteVolumeCoverEntry(key);
  if (entry.data.length > COVER_CACHE_MAX_BYTES) return;
  while (
    volumeCoverCache.size >= COVER_CACHE_MAX_ENTRIES ||
    (volumeCoverCacheBytes + entry.data.length > COVER_CACHE_MAX_BYTES &&
      volumeCoverCache.size > 0)
  ) {
    const oldest = volumeCoverCache.keys().next().value;
    if (oldest === undefined) break;
    deleteVolumeCoverEntry(oldest);
  }
  volumeCoverCache.set(key, entry);
  volumeCoverCacheBytes += entry.data.length;
}

function clearCoverCaches(): void {
  seriesCoverCache.clear();
  seriesCoverCacheBytes = 0;
  seriesCoverInflight.clear();
  volumeCoverCache.clear();
  volumeCoverCacheBytes = 0;
  volumeCoverInflight.clear();
  volumeSeriesById.clear();
}

// Another Kavita's covers; the listings clear themselves on the same change.
onSettingChange("kavita-connection", clearCoverCaches);

/** Forget a series' cover (every cover when no id is given), along with the
 *  cached library listings whose cover links point at it. */
export function invalidateSeriesCoverCache(seriesId?: number): void {
  invalidateLibrarySeriesListings(
    seriesId === undefined ? undefined : [seriesId]
  );
  if (seriesId === undefined) {
    clearCoverCaches();
    return;
  }
  for (const [key, entry] of Array.from(seriesCoverCache.entries())) {
    if (entry.seriesId === seriesId) deleteSeriesCoverEntry(key);
  }
  const marker = `\0${seriesId}\0`;
  for (const key of Array.from(seriesCoverInflight.keys())) {
    if (key.includes(marker)) seriesCoverInflight.delete(key);
  }
  // Evict cached volume covers belonging to this series (or whose series is unknown).
  for (const [key, entry] of Array.from(volumeCoverCache.entries())) {
    const owner = volumeSeriesById.get(entry.volumeId);
    if (owner === undefined || owner === seriesId) deleteVolumeCoverEntry(key);
  }
  for (const key of Array.from(volumeCoverInflight.keys())) {
    const parts = key.split("\0");
    const volId = Number(parts[1]);
    const owner = Number.isFinite(volId)
      ? volumeSeriesById.get(volId)
      : undefined;
    if (owner === undefined || owner === seriesId)
      volumeCoverInflight.delete(key);
  }
}
