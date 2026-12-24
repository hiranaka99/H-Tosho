/** Hitomi.la descriptor. */

import {
  reference,
  referenceText,
  searchLanguage,
  webUrl,
} from "./reference.js";
import type { DoujinProviderDescriptor, DoujinSortOption } from "./types.js";

const HOSTS = new Set(["hitomi.la", "www.hitomi.la"]);

/**
 * Gallery paths, in every shape H-Tosho has accepted:
 *  - `/reader/<id>.html`, `/galleries/<id>.html`, and category pages with or
 *    without a title slug (`/doujinshi/<slug>-<id>.html`, `/cg/<id>.html`);
 *  - category links without `.html` (`/g/<id>`, `/doujinshi/<id>/`, …);
 *  - the bare `/<id>` form.
 */
const GALLERY_PATHS = [
  /^\/[^/]+\/(?:[^/]*-)?(\d+)\.html$/,
  /^\/(?:g|doujinshi|manga|cg)\/(\d+)\/?$/i,
  /^\/(\d+)\/?$/,
];

/** Hitomi's search language when a query names none. */
export const HITOMI_DEFAULT_LANGUAGE = "english";

/**
 * A Hitomi `namespace:value` filter term. The shared parody filter is
 * Hitomi's `series` namespace, and values are lowercase with underscores for
 * spaces, including spaces within a language name.
 */
export function hitomiFilterTerm(namespace: string, value: string): string {
  const ns = namespace === "parody" ? "series" : namespace;
  return `${ns}:${value.toLowerCase().replace(/\s+/g, "_")}`;
}

/** The lists Hitomi files a tag under: plain, or by the gender it is about. */
export const HITOMI_TAG_NAMESPACES = ["tag", "female", "male"] as const;

/**
 * hitomi.la's own sort menu. `popular` (the yearly index) is still accepted
 * internally but not offered: it duplicates `popular-year`. Kept literal so
 * the All sources menu can be typed from it.
 */
export const HITOMI_SORTS = [
  { value: "default", label: "Newest" },
  { value: "date-published", label: "Date published" },
  { value: "random", label: "Random" },
  { value: "popular-today", label: "Popular — today" },
  { value: "popular-week", label: "Popular — this week" },
  { value: "popular-month", label: "Popular — this month" },
  { value: "popular-year", label: "Popular — this year" },
] as const satisfies readonly DoujinSortOption[];

export const hitomiDescriptor: DoujinProviderDescriptor = {
  id: "hitomi",
  name: "Hitomi.la",
  color: "#ff5722",
  sorts: HITOMI_SORTS,
  capabilities: {
    watch: true,
    recommend: true,
    pacedPages: false,
    foundByCover: true,
  },
  // Hitomi tolerates parallel searches.
  watchCheckConcurrency: 3,
  proxiedCoverHosts: "all",
  defaultLanguage: HITOMI_DEFAULT_LANGUAGE,
  // Probed 2026-12-02: a plain keyword reads titles as well as tags, there is
  // no `decensored` tag, and `or` asks for either word.
  uncensoredArtistQuery(artist, language) {
    return [
      hitomiFilterTerm("artist", artist.trim()),
      "uncensored or decensored",
      hitomiFilterTerm(
        "language",
        searchLanguage(language, HITOMI_DEFAULT_LANGUAGE)
      ),
    ].join(" ");
  },
  parseGalleryReference(input, options = {}) {
    const value = referenceText(input);
    if (!value) return null;
    if (/^\d+$/.test(value))
      return options.bareId ? reference("hitomi", value) : null;
    const url = webUrl(value);
    if (!url || !HOSTS.has(url.hostname)) return null;
    for (const path of GALLERY_PATHS) {
      const id = path.exec(url.pathname)?.[1];
      if (id) return reference("hitomi", id);
    }
    return null;
  },
};
