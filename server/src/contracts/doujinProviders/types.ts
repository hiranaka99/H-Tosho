/**
 * The descriptor contract: the pure facts a Doujin Provider states about
 * itself. Both the server and the web import descriptors, so nothing here (or
 * in any descriptor) may import server I/O: no settings, HTTP, database or
 * downloader modules. Facts that change at runtime (the active E-Hentai site,
 * whether an account is saved) are not descriptor facts; they stay in the
 * providers HTTP payload.
 */

import type { DoujinSource, EhentaiSite } from "../doujin.js";

/** A gallery an ID or URL points at, on one Doujin Provider. */
export interface GalleryReference {
  source: DoujinSource;
  /** The gallery ID in its stored form (E-Hentai: canonical `<gid>-<token>`). */
  galleryId: string;
  /**
   * The canonical gallery key, `<source>:<galleryId>`. Byte-identical to the
   * keys already stored for downloads, duplicates, watches and history.
   */
  key: string;
  /** E-Hentai family only: the site a gallery URL pointed at. */
  site?: EhentaiSite;
  /** E-Hentai family only: the canonical gallery URL on that site. */
  url?: string;
}

export interface GalleryReferenceOptions {
  /**
   * Accept a bare gallery ID as well as a URL. Only callers that already know
   * the Doujin Provider may set it: every Doujin Provider uses numeric IDs, so
   * a bare number on its own is ambiguous.
   */
  bareId?: boolean;
}

/**
 * Every result ordering any Doujin Provider offers. A Doujin Provider
 * advertises its own subset in `sorts`; the sort field is sent separately from
 * the query.
 */
export const DOUJIN_SORTS = [
  "default",
  "popular",
  "popular-week",
  "popular-today",
  "popular-month",
  "popular-year",
  "date-published",
  "random",
] as const;
export type DoujinSort = (typeof DOUJIN_SORTS)[number];

/** One entry of a Doujin Provider's sort menu. */
export interface DoujinSortOption {
  readonly value: DoujinSort;
  /** Menu label, e.g. "Popular — this month". */
  readonly label: string;
}

/**
 * What a Doujin Provider supports. Callers gate on these flags instead of
 * checking Doujin Provider names, so turning a capability on starts here.
 */
export interface DoujinProviderCapabilities {
  /** Searches can be watched: created, filtered and reviewed in Following. */
  readonly watch: boolean;
  /** The Doujin Provider supplies recommendation candidates. */
  readonly recommend: boolean;
  /** Its page images can only be fetched with a pause between them, so a
   *  reader asks for the page on screen before any other. */
  readonly pacedPages: boolean;
  /** A Better Edition Search finds its galleries by their cover, whatever their
   *  title. Turn it on once the image thresholds were tested there
   *  (docs/adr/0002-better-edition-search-compares-images.md): without it, a
   *  find needs a matching title. */
  readonly foundByCover: boolean;
}

export interface DoujinProviderDescriptor {
  readonly id: DoujinSource;
  /** Display name. E-Hentai's site-specific name is a runtime fact. */
  readonly name: string;
  /** Brand colour used for badges and source chips. */
  readonly color: string;
  readonly capabilities: DoujinProviderCapabilities;
  /**
   * How many of its watches a Following check searches at once. Only a
   * Doujin Provider that tolerates parallel searches has more than 1.
   */
  readonly watchCheckConcurrency: number;
  /**
   * The sorts this Doujin Provider honours, in menu order, starting with
   * `default`. The single source for the server's sorts metadata and the web's
   * sort menus; a sort that is not listed falls back to `default`.
   */
  readonly sorts: readonly DoujinSortOption[];
  /**
   * Cover hosts the browser can't load directly (their CDNs need a Referer it
   * can't send), so the server's media proxy must serve them: `"all"` for
   * every http(s) cover, or the exact hostnames. Covers stay raw inside the
   * server; they are made public only on the way out (see `coverNeedsProxy`).
   */
  readonly proxiedCoverHosts: "all" | readonly string[];
  /**
   * The language this Doujin Provider's search uses when a query names none,
   * in its own vocabulary (lowercase).
   */
  readonly defaultLanguage: string;
  /**
   * The native query for one artist's galleries marked uncensored or
   * decensored, in one language (`defaultLanguage` when none is given). The
   * query names its language itself, so it can go to the adapter's search or
   * paged search as it is. The artist is written the way this Doujin
   * Provider's artist filters are; how the marking is asked for follows the
   * live probe recorded in docs/architecture.md.
   */
  uncensoredArtistQuery(artist: string, language?: string | null): string;
  /**
   * Recognise a reference to one of this Doujin Provider's galleries.
   * Returns null for non-gallery URLs, other sites' links, and (unless
   * `bareId` is set) bare IDs.
   */
  parseGalleryReference(
    input: unknown,
    options?: GalleryReferenceOptions
  ): GalleryReference | null;
}
