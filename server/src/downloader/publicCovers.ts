/**
 * Public covers: the one place gallery covers are made loadable by the
 * browser, on the way out of the server. Covers stay raw everywhere inside it
 * (adapter search results, caches, stored rows); routes that return galleries
 * apply this projection to what they send. Which covers need the media proxy
 * is a Doujin Provider descriptor fact (`proxiedCoverHosts`).
 */

import {
  isDoujinSource,
  type UnifiedSearchEntry,
} from "../contracts/doujin.js";
import { coverNeedsProxy } from "../contracts/doujinProviders/index.js";
import type { WatchedSearch } from "../contracts/following.js";

/** Wrap an absolute image URL in a same-origin `/media` proxy URL (base64url-encoded). */
export function mediaProxyUrl(url: string): string {
  const b64 = Buffer.from(url, "utf8").toString("base64url");
  return `/media?u=${b64}`;
}

/** The public form of one Doujin Provider cover URL. */
export function publicCoverUrl<U extends string | null | undefined>(
  source: string | undefined,
  coverUrl: U
): U | string {
  if (typeof coverUrl !== "string" || !isDoujinSource(source)) return coverUrl;
  return coverNeedsProxy(source, coverUrl) ? mediaProxyUrl(coverUrl) : coverUrl;
}

/**
 * Project a gallery for an HTTP response: its cover becomes public, and
 * nothing else changes. Returns a copy when the cover changes, so cached and
 * stored objects are never touched.
 */
export function publicCover<
  T extends { source?: string; coverUrl?: string | null },
>(gallery: T): T {
  const coverUrl = publicCoverUrl(gallery.source, gallery.coverUrl);
  return coverUrl === gallery.coverUrl ? gallery : { ...gallery, coverUrl };
}

function publicEntry(entry: UnifiedSearchEntry): UnifiedSearchEntry {
  return {
    ...entry,
    primary: publicCover(entry.primary),
    variants: entry.variants.map(publicCover),
  };
}

/** Project All sources cards (and their variants) in a page or progress event. */
export function publicUnifiedCovers<
  T extends { items: UnifiedSearchEntry[]; updates: UnifiedSearchEntry[] },
>(page: T): T {
  return {
    ...page,
    items: page.items.map(publicEntry),
    updates: page.updates.map(publicEntry),
  };
}

/** Project a watch's latest finds. They carry no source: the watch's applies. */
export function publicWatchCovers(watch: WatchedSearch): WatchedSearch {
  return {
    ...watch,
    lastResults: watch.lastResults.map((r) => ({
      ...r,
      coverUrl: publicCoverUrl(watch.source, r.coverUrl),
    })),
  };
}
