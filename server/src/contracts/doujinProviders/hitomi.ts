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

export const hitomiDescriptor: DoujinProviderDescriptor = {
  id: "hitomi",
  name: "Hitomi.la",
  color: "#ff5722",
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
