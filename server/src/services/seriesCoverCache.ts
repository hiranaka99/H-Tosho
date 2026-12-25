import { createHash } from "node:crypto";
import type { KavitaCoverImage } from "../kavita/types.js";
import { BoundedTtlCache } from "../lib/boundedTtlCache.js";
import { invalidateLibrarySeriesListings } from "./librarySeriesListings.js";
import { onSettingChange } from "./settings.js";

export interface CachedCover {
  /** The series or volume the cover belongs to. */
  ownerId: number;
  data: Buffer;
  contentType: string;
  etag: string;
}

function createCoverCache() {
  const entries = new BoundedTtlCache<CachedCover>({
    maxEntries: 200,
    maxWeight: 32 * 1024 * 1024,
    weight: (cover) => cover.data.length,
  });
  const inflight = new Map<
    string,
    { ownerId: number; cover: Promise<CachedCover | null> }
  >();

  return {
    /** The cached cover, or the shared answer of `fetch`. An answer whose key
     *  was cleared while it loaded is returned but not kept. */
    async load(
      key: string,
      ownerId: number,
      fetch: () => Promise<KavitaCoverImage | null>
    ): Promise<CachedCover | null> {
      const hit = entries.get(key);
      if (hit) return hit;
      const running = inflight.get(key);
      if (running) return running.cover;
      const pending = {
        ownerId,
        cover: fetch()
          .then((cover) => {
            if (!cover) return null;
            const { data, contentType } = cover;
            const etag = `W/"${data.length.toString(36)}-${createHash("sha1").update(data).digest("base64url").slice(0, 22)}"`;
            const entry = { ownerId, data, contentType, etag };
            if (inflight.get(key) === pending) entries.set(key, entry);
            return entry;
          })
          .finally(() => {
            if (inflight.get(key) === pending) inflight.delete(key);
          }),
      };
      inflight.set(key, pending);
      return pending.cover;
    },
    /** Forget the covers of one owner, or every cover. */
    clear(ownerId?: number): void {
      entries.deleteWhere(
        (cover) => ownerId === undefined || cover.ownerId === ownerId
      );
      for (const [key, entry] of inflight)
        if (ownerId === undefined || entry.ownerId === ownerId)
          inflight.delete(key);
    },
  };
}

export const seriesCovers = createCoverCache();
export const volumeCovers = createCoverCache();

// Another Kavita's covers; the listings clear themselves on the same change.
onSettingChange("kavita-connection", () => {
  seriesCovers.clear();
  volumeCovers.clear();
});

/** Forget a series' cover (every cover when no id is given), along with the
 *  cached library listings whose cover links point at it. A volume's series is
 *  not known here, so every volume cover goes too. */
export function invalidateSeriesCoverCache(seriesId?: number): void {
  invalidateLibrarySeriesListings(
    seriesId === undefined ? undefined : [seriesId]
  );
  seriesCovers.clear(seriesId);
  volumeCovers.clear();
}
