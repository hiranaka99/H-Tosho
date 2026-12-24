/**
 * E-Hentai descriptor. E-Hentai and ExHentai are two sites of this one Doujin
 * Provider; a gallery has one identity across both. Which site is active is a
 * runtime fact (the saved account), not a descriptor fact.
 */

import {
  ehentaiHost,
  ehentaiSiteForHost,
  type EhentaiSite,
} from "../doujin.js";
import { reference, referenceText, searchLanguage } from "./reference.js";
import type { DoujinProviderDescriptor } from "./types.js";

const GID_RE = /^[1-9]\d{0,9}$/;
// The site uses 10-character tokens. Keep accepting the 12-character IDs
// previously accepted by H-Tosho so persisted queue/history entries still load.
const TOKEN_RE = /^(?:[0-9a-f]{10}|[0-9a-f]{12})$/;

/**
 * Canonical E-Hentai gallery identity. The `(gid, token)` pair is validated
 * once; the canonical ID is the shared queue/ownership key across both family
 * hosts. A bare gid without its token is never a resolvable identity.
 */
export interface EhentaiGalleryIdentity {
  gid: string;
  token: string;
  canonicalId: string;
}

/** A validated gallery URL on one family host, with its canonical form. */
export interface EhentaiGalleryUrl extends EhentaiGalleryIdentity {
  /** The actual host the locator points at. */
  site: EhentaiSite;
  /** Canonical `https://<host>/g/<gid>/<token>/` URL. */
  url: string;
}

function identity(
  gid: string,
  rawToken: string
): EhentaiGalleryIdentity | null {
  const token = rawToken.toLowerCase();
  if (!GID_RE.test(gid) || !TOKEN_RE.test(token)) return null;
  return { gid, token, canonicalId: `${gid}-${token}` };
}

/** Validate and canonicalize a bare `<gid>-<token>` gallery ID. */
export function parseEhentaiGalleryId(
  input: unknown
): EhentaiGalleryIdentity | null {
  if (typeof input !== "string" || input.length > 64) return null;
  const m = /^(\d+)-([0-9a-fA-F]{10}|[0-9a-fA-F]{12})$/.exec(input.trim());
  return m ? identity(m[1], m[2]) : null;
}

/**
 * Parse a gallery locator from either family host. Only exact-host, HTTPS,
 * `/g/<gid>/<token>/` URLs are accepted. Rejected: other schemes, ports,
 * userinfo, mirrors/subdomains, query/fragment, non-gallery paths, and
 * malformed gid/token. A bare numeric ID is not a locator.
 */
export function parseEhentaiGalleryUrl(raw: unknown): EhentaiGalleryUrl | null {
  if (typeof raw !== "string" || raw.length > 1024) return null;
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const site = ehentaiSiteForHost(url.hostname);
  if (!site) return null;
  if (
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== ""
  )
    return null;
  const m = /^\/g\/(\d+)\/([0-9a-fA-F]{10}|[0-9a-fA-F]{12})\/?$/.exec(
    url.pathname
  );
  const id = m ? identity(m[1], m[2]) : null;
  if (!id) return null;
  return { ...id, site, url: ehentaiGalleryUrl(site, id.gid, id.token) };
}

export function ehentaiGalleryUrl(
  site: EhentaiSite,
  gid: string,
  token: string
): string {
  return `https://${ehentaiHost(site)}/g/${gid}/${token.toLowerCase()}/`;
}

/**
 * A tag filter value in E-Hentai's exact form, e.g. `artist:"two words$"`.
 * E-Hentai tag searches are partial by default: `artist:"mana"` also matches
 * `soguni mana` or `manatsu`, so the value carries the `$` exact-match suffix
 * inside the quotes.
 */
export function ehentaiExactTag(value: string): string {
  return `"${value.replace(/["$]/g, "").trim()}$"`;
}

/** E-Hentai's search language when a query names none. */
export const EHENTAI_DEFAULT_LANGUAGE = "english";

/**
 * The language terms in E-Hentai query text (`language:`, `lang:` or `l:`,
 * optionally `~` or `weak:`). Exclusions (`-language:`) aren't language terms:
 * they leave the search on the default language.
 */
export function ehentaiLanguageTerms(query: string): string[] {
  return (query.match(/(?:[^\s"]+|"[^"]*")+/g) ?? []).filter((term) =>
    /^(?:~)?(?:weak:)?(?:language|lang|l):/i.test(term)
  );
}

/**
 * An E-Hentai watch query that names its language explicitly. `language` is
 * the language the search used outside its query text (an All sources lane
 * option): it is written back as an exact language term. Without one, or with
 * `"all"`, a query that already has a language term is kept as it is, and one
 * without gets the default language, so the saved query shows what a check
 * searches.
 */
export function ehentaiWatchQuery(query: string, language?: string): string {
  const base = query.trim();
  const name = (language ?? "").trim().toLowerCase();
  if (name && name !== "all")
    return [base, `language:"${name}$"`].filter(Boolean).join(" ");
  if (ehentaiLanguageTerms(base).length) return base;
  return [base, `language:"${EHENTAI_DEFAULT_LANGUAGE}$"`]
    .filter(Boolean)
    .join(" ");
}

/** E-Hentai cover CDN hosts. They are hotlink-protected (they need a family
 *  Referer), so their covers go through the media proxy. `s.exhentai.org`
 *  serves ExHentai list thumbnails. */
export const EHENTAI_COVER_HOSTS: readonly string[] = [
  "ehgt.org",
  "t1.e-hentai.org",
  "t2.e-hentai.org",
  "t3.e-hentai.org",
  "ehgt.e-hentai.org",
  "s.exhentai.org",
];

export const ehentaiDescriptor: DoujinProviderDescriptor = {
  id: "ehentai",
  name: "E-Hentai",
  color: "#00a1d6",
  // E-Hentai search has no ordering parameter.
  sorts: [{ value: "default", label: "Newest" }],
  // E-Hentai watches need a saved E-Hentai account (see watchedSearches);
  // E-Hentai supplies no recommendations.
  capabilities: {
    watch: true,
    recommend: false,
    pacedPages: true,
    foundByCover: true,
  },
  watchCheckConcurrency: 1,
  proxiedCoverHosts: EHENTAI_COVER_HOSTS,
  defaultLanguage: EHENTAI_DEFAULT_LANGUAGE,
  // Probed 2026-12-02 on e-hentai.org (ExHentai is assumed to search the same
  // way): a plain keyword reads titles as well as tags, `decensored` also
  // finds the `other:uncensored` tag, and `~` asks for either word.
  uncensoredArtistQuery(artist, language) {
    return [
      `artist:${ehentaiExactTag(artist)}`,
      "~uncensored ~decensored",
      `language:${ehentaiExactTag(
        searchLanguage(language, EHENTAI_DEFAULT_LANGUAGE)
      )}`,
    ].join(" ");
  },
  parseGalleryReference(input, options = {}) {
    const value = referenceText(input);
    if (!value) return null;
    const fromUrl = parseEhentaiGalleryUrl(value);
    if (fromUrl)
      return reference("ehentai", fromUrl.canonicalId, {
        site: fromUrl.site,
        url: fromUrl.url,
      });
    if (!options.bareId) return null;
    const fromId = parseEhentaiGalleryId(value);
    return fromId ? reference("ehentai", fromId.canonicalId) : null;
  },
};
