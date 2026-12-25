import { BoundedTtlCache } from "../lib/boundedTtlCache.js";
import { boundedSet } from "../lib/collections.js";
import { invalidateLibrarySeriesListings } from "./librarySeriesListings.js";
import { onSettingChange } from "./settings.js";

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

const COVER_CACHE_LIMITS = {
  maxEntries: 200,
  maxWeight: 32 * 1024 * 1024,
  weight: (cover: { data: Buffer }) => cover.data.length,
};
export const seriesCoverCache = new BoundedTtlCache<CachedSeriesCover>(
  COVER_CACHE_LIMITS
);
export const seriesCoverInflight = new Map<
  string,
  Promise<CachedSeriesCover>
>();

export const volumeCoverCache = new BoundedTtlCache<CachedVolumeCover>(
  COVER_CACHE_LIMITS
);
export const volumeCoverInflight = new Map<
  string,
  Promise<CachedVolumeCover | null>
>();
const volumeSeriesById = new Map<number, number>();

export function rememberVolumeSeries(volumeId: number, seriesId: number): void {
  boundedSet(volumeSeriesById, VOLUME_SERIES_MAP_MAX, volumeId, seriesId);
}

function clearCoverCaches(): void {
  seriesCoverCache.clear();
  seriesCoverInflight.clear();
  volumeCoverCache.clear();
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
  seriesCoverCache.deleteWhere((cover) => cover.seriesId === seriesId);
  const marker = `\0${seriesId}\0`;
  for (const key of Array.from(seriesCoverInflight.keys())) {
    if (key.includes(marker)) seriesCoverInflight.delete(key);
  }
  // Evict cached volume covers belonging to this series (or whose series is unknown).
  volumeCoverCache.deleteWhere(({ volumeId }) => {
    const owner = volumeSeriesById.get(volumeId);
    return owner === undefined || owner === seriesId;
  });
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
