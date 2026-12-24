/** nHentai descriptor. */

import {
  reference,
  referenceText,
  searchLanguage,
  webUrl,
} from "./reference.js";
import type { DoujinProviderDescriptor, DoujinSortOption } from "./types.js";

const HOSTS = new Set(["nhentai.net", "www.nhentai.net"]);

/** `/g/<id>` (optionally a reader page `/g/<id>/<page>/`) and `/gallery/<id>`. */
const GALLERY_PATH = /^\/(?:g|gallery)\/(\d+)(?:\/(?:[^/]+\/?)?)?$/i;

/** Bare forms: `<id>`, nHentai's own `#<id>` shorthand, or a site-relative
 *  gallery path. Like any bare ID they need the Doujin Provider to be known. */
const BARE_ID = /^#?\s*(\d+)$/;
const RELATIVE_PATH = /^\/(?:g|gallery)\/(\d+)\/?(?:[?#].*)?$/i;

/** nHentai's search language when a query names none. */
export const NHENTAI_DEFAULT_LANGUAGE = "english";

/** A filter value in nHentai's quoted form, e.g. `artist:"two words"`. */
export function nhentaiQuoted(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** A language as nHentai's language tags name it: lowercase, no spaces. */
export function nhentaiLanguageName(value: string): string {
  return value.toLowerCase().replace(/\s+/g, "");
}

/** nhentai.net's own sort controls. Kept literal so the All sources menu can
 *  be typed from them. */
export const NHENTAI_SORTS = [
  { value: "default", label: "Newest" },
  { value: "popular", label: "Popular — all time" },
  { value: "popular-week", label: "Popular — this week" },
  { value: "popular-today", label: "Popular — today" },
  { value: "popular-month", label: "Popular — this month" },
] as const satisfies readonly DoujinSortOption[];

export const nhentaiDescriptor: DoujinProviderDescriptor = {
  id: "nhentai",
  name: "nHentai",
  color: "#e91e63",
  sorts: NHENTAI_SORTS,
  // nHentai no longer supplies recommendations: its rate limits made each
  // refresh take 30+ seconds.
  capabilities: {
    watch: true,
    recommend: false,
    pacedPages: false,
    foundByCover: true,
  },
  watchCheckConcurrency: 1,
  proxiedCoverHosts: [],
  defaultLanguage: NHENTAI_DEFAULT_LANGUAGE,
  // Probed 2026-12-02: a plain keyword reads titles as well as tags, there is
  // no `decensored` tag, and a query can't ask for either of two words. The
  // `uncensored` keyword returns every gallery carrying the tag, so it stands
  // alone; a gallery marked only "decensored" in its title is missed.
  uncensoredArtistQuery(artist, language) {
    return [
      `artist:${nhentaiQuoted(artist.trim())}`,
      "uncensored",
      `language:${nhentaiQuoted(
        nhentaiLanguageName(searchLanguage(language, NHENTAI_DEFAULT_LANGUAGE))
      )}`,
    ].join(" ");
  },
  parseGalleryReference(input, options = {}) {
    const value = referenceText(input);
    if (!value) return null;
    const bare = BARE_ID.exec(value)?.[1] ?? RELATIVE_PATH.exec(value)?.[1];
    if (bare) return options.bareId ? reference("nhentai", bare) : null;
    const url = webUrl(value);
    if (!url || !HOSTS.has(url.hostname)) return null;
    const id = GALLERY_PATH.exec(url.pathname)?.[1];
    return id ? reference("nhentai", id) : null;
  },
};
