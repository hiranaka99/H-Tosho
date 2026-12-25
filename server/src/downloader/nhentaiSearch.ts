import { queryTerms } from "../contracts/doujinProviders/index.js";
import { NHENTAI_DEFAULT_LANGUAGE } from "../contracts/doujinProviders/nhentai.js";

/** Namespace aliases used by the official nHentai search bar. */
export const NHENTAI_TAG_NAMESPACES: Record<string, string> = {
  tag: "tag",
  tags: "tag",
  artist: "artist",
  artists: "artist",
  parody: "parody",
  parodies: "parody",
  character: "character",
  characters: "character",
  group: "group",
  groups: "group",
  language: "language",
  languages: "language",
  category: "category",
  categories: "category",
};

/** Artist-only searches use the exact tag listing. Leave compound queries to
 * the search engine so their operators and exclusions keep their meaning. */
export function nhentaiArtistSearch(
  query: string
): { slug: string; language: string } | null {
  let artist: string | undefined;
  let language = NHENTAI_DEFAULT_LANGUAGE;
  let languageSpecified = false;
  try {
    const url = new URL(query.trim());
    const match = /^\/artist\/([^/]+)\/?$/.exec(url.pathname);
    if (
      url.protocol === "https:" &&
      url.hostname === "nhentai.net" &&
      !url.port &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash &&
      match
    ) {
      return { slug: decodeURIComponent(match[1]), language };
    }
  } catch {
    /* ordinary query */
  }
  for (const term of queryTerms(query.trim())) {
    const field = /^(artists?|languages?):(.+)$/i.exec(term);
    if (!field) return null;
    let value = field[2];
    if (value.startsWith('"')) {
      try {
        const parsed: unknown = JSON.parse(value);
        if (typeof parsed !== "string") return null;
        value = parsed;
      } catch {
        return null;
      }
    }
    if (typeof value !== "string" || !value.trim() || /[*?]/.test(value))
      return null;
    if (/^artist/i.test(field[1])) {
      if (artist) return null;
      artist = value.trim();
    } else {
      if (languageSpecified) return null;
      languageSpecified = true;
      language = value.trim().toLowerCase();
    }
  }
  return artist
    ? { slug: artist.toLowerCase().replace(/\s+/g, "-"), language }
    : null;
}

/**
 * An artist's galleries marked uncensored in one language, as
 * `uncensoredArtistQuery()` writes it: the one compound query that the artist
 * listing can answer too, by the tags and titles of its rows.
 */
export function nhentaiUncensoredArtistSearch(
  query: string
): { artist: string; language: string } | null {
  const match = /^artist:"([^"\\]+)" uncensored language:"([^"\\]+)"$/.exec(
    query.trim()
  );
  return match ? { artist: match[1], language: match[2] } : null;
}

/** `language:all` is H-Tosho's "no language restriction" directive, not
 * nHentai syntax: it suppresses the English default and is never sent. */
const ALL_LANGUAGES = /^languages?:(?:all|"all")$/i;

/** The query sent to nHentai's search engine: the user's terms plus the
 *  English default (unless a language is given) and banned-tag exclusions.
 *  Empty when nothing is left to search once `language:all` is stripped, so
 *  callers treat it like an empty query. */
export function nhentaiSearchQuery(query: string, banned = ""): string {
  let q = query.trim();
  const terms = queryTerms(q);
  const explicitLanguage = terms.some((term) => /^languages?:\S/i.test(term));
  if (terms.some((term) => ALL_LANGUAGES.test(term)))
    q = terms.filter((term) => !ALL_LANGUAGES.test(term)).join(" ");
  if (!q) return "";
  return [
    q,
    explicitLanguage ? "" : `language:${NHENTAI_DEFAULT_LANGUAGE}`,
    banned,
  ]
    .filter(Boolean)
    .join(" ");
}

export function nhentaiAutocompleteQuery(
  query: string
): { query: string; type?: string } | null {
  const term = query.trim().replace(/^[-–—]/, "");
  const field = /^([a-z_]+):(.*)$/is.exec(term);
  if (!field) return term ? { query: term.replace(/^"|"$/g, "") } : null;
  const type = NHENTAI_TAG_NAMESPACES[field[1].toLowerCase()];
  // Numeric, date and title filters are search operators, not tag lookups.
  if (!type) return null;
  return { type, query: field[2].replace(/^"|"$/g, "") };
}

/** A banned tag: one name in a namespace, or anywhere when it has none. */
export interface NhentaiBan {
  ns?: string;
  name: string;
}

export function parseNhentaiBan(value: string): NhentaiBan | null {
  const raw = value.trim().replace(/^-/, "");
  const field = /^([a-z_]+):(.*)$/is.exec(raw);
  const ns = field && NHENTAI_TAG_NAMESPACES[field[1].toLowerCase()];
  const name = (ns ? field[2].trim() : raw).replace(/"/g, "");
  if (!name) return null;
  return ns ? { ns, name } : { name };
}

/** The query term that leaves a banned tag out. Quoted, so that a tag of
 *  several words is matched whole. */
export const nhentaiBanTerm = ({ ns, name }: NhentaiBan): string =>
  `-${ns ? `${ns}:` : ""}"${name}"`;
