import type { KavitaSeriesMetadataDto } from "../kavita/types.js";
import { onSettingChange } from "./settings.js";
import { boundedSet } from "../lib/collections.js";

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
  boundedSet(fullMetaCache, MAX_CACHE_ENTRIES, id, { at, meta });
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
