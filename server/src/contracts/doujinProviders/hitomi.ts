/** Hitomi.la descriptor. */

import { reference, referenceText, webUrl } from "./reference.js";
import type { DoujinProviderDescriptor } from "./types.js";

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

/**
 * A Hitomi `namespace:value` filter term. The shared parody filter is
 * Hitomi's `series` namespace, and values are lowercase with underscores for
 * spaces (language names are lowercased as they are).
 */
export function hitomiFilterTerm(namespace: string, value: string): string {
  const ns = namespace === "parody" ? "series" : namespace;
  const lower = value.toLowerCase();
  return `${ns}:${namespace === "language" ? lower : lower.replace(/\s+/g, "_")}`;
}

export const hitomiDescriptor: DoujinProviderDescriptor = {
  id: "hitomi",
  name: "Hitomi.la",
  color: "#ff5722",
  // hitomi.la's own sort menu. `popular` (the yearly index) is still accepted
  // internally but not offered: it duplicates `popular-year`.
  sorts: [
    { value: "default", label: "Newest" },
    { value: "date-published", label: "Date published" },
    { value: "random", label: "Random" },
    { value: "popular-today", label: "Popular — today" },
    { value: "popular-week", label: "Popular — this week" },
    { value: "popular-month", label: "Popular — this month" },
    { value: "popular-year", label: "Popular — this year" },
  ],
  capabilities: { watch: true, recommend: true },
  proxiedCoverHosts: "all",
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
