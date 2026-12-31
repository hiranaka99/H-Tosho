/**
 * E-Hentai / ExHentai provider.
 *
 * - Search: the site's own tagged search form (f_search), parsed from
 *   compact HTML list pages; bounded gdata batches hydrate language,
 *   dates, page counts, and namespaced tags.
 * - Duplicate preflight uses gdata. Full resolution reads the gallery's own
 *   pages, with ordered lazy /s/ references resolved just before transfer.
 * - The whole provider shares the family pacing gate and the stored account.
 */

import {
  ehentaiFetchText,
  ehentaiApiPost,
  ehentaiTagSuggestions,
  fetchEhentaiImage,
  fetchEhentaiImageBuffer,
  EhentaiUpstreamError,
  type EhentaiFetchOptions,
  IMAGE_CONTENT_TYPES,
} from "./ehentaiClient.js";
import { getEhentaiGate } from "./ehentaiGate.js";
import { parseEhentaiGdata, gdataNumber } from "./ehentaiGdata.js";
import {
  ehentaiHost,
  ehentaiSiteForHost,
  type EhentaiSite,
} from "../contracts/doujin.js";
import {
  ehentaiDescriptor,
  parseEhentaiGalleryId,
  parseEhentaiGalleryUrl,
  ehentaiExactTag,
  ehentaiGalleryUrl,
  ehentaiLanguageTerms,
  EHENTAI_DEFAULT_LANGUAGE,
  type EhentaiGalleryIdentity,
} from "../contracts/doujinProviders/ehentai.js";
import type { EhentaiSessionInput } from "../contracts/ehentai.js";
import {
  getEhentaiAccountSnapshot,
  EhentaiAccountCryptoError,
} from "../services/ehentaiAccount.js";
import { getDownloaderSettings } from "../services/settings.js";
import type {
  DoujinProvider,
  DoujinSearchResult,
  DoujinGallery,
} from "./types.js";
import { descriptorIdentity, ensureStartsWithinBudget } from "./types.js";
import type { DoujinSuggestion } from "../contracts/replies.js";
import { BoundedTtlCache } from "../lib/boundedTtlCache.js";
import { awaitWithSignal } from "../lib/abort.js";
import { ProviderLookupCache } from "../providers/lookupCache.js";
import { decodeHtmlEntities } from "./util.js";
import type { EhentaiGdataEntry } from "./ehentaiGdata.js";
import { isRecord, parseJson } from "../contracts/guards.js";

/** E-Hentai reads this much of a query and drops the terms after it without saying so. */
const QUERY_MAX_LENGTH = 200;
const LIST_PAGE_LIMIT = 50; // the site's max per-list-page rendering
// f_cats excludes categories: enable only Doujinshi (2), Manga (4), Artist CG (8).
const SEARCH_CATEGORY_MASK = "1009"; // 1023 & ~(2 | 4 | 8)

// ---------------- account/session ----------------

interface ResolvedSession {
  site: EhentaiSite;
  revision: number;
  session: EhentaiSessionInput;
}

/** Resolve the family site + session for a request. A stored-but-undecryptable
 *  session is an explicit configuration error, never an anonymous fallback:
 *  silently degrading to public E-Hentai would surface a subset of the catalog
 *  the user paid for. */
function currentSession(): ResolvedSession {
  // One record read per call (site, revision, and envelope come from the same
  // snapshot, so they can never straddle a concurrent save).
  let account: ReturnType<typeof getEhentaiAccountSnapshot>;
  try {
    account = getEhentaiAccountSnapshot();
  } catch {
    throw new EhentaiUpstreamError(
      "The E-Hentai account cannot be read. Re-save your account in Settings → Sources.",
      "denied"
    );
  }
  const { site, revision } = account;
  let session: EhentaiSessionInput | null;
  try {
    session = account.readSession();
  } catch (error) {
    if (error instanceof EhentaiAccountCryptoError) {
      throw new EhentaiUpstreamError(
        "The stored E-Hentai session cannot be decrypted. Re-save your account cookies in Settings → Sources.",
        "denied"
      );
    }
    throw error;
  }
  if (!session) {
    throw new EhentaiUpstreamError(
      "No E-Hentai account is saved. Add your account under Settings → Sources → E-Hentai account.",
      "denied"
    );
  }
  return { site, revision, session };
}

// ---------------- query construction ----------------

/** Supported language names; the site filters through language tags. */
export const EHENTAI_LANGUAGES = new Set([
  "all",
  "japanese",
  "english",
  "chinese",
  "korean",
  "french",
  "german",
  "italian",
  "spanish",
  "indonesian",
  "polish",
  "russian",
  "thai",
  "ukrainian",
  "vietnamese",
  "danish",
  "dutch",
  "portuguese",
  "catalan",
  "finnish",
  "hungarian",
  "norwegian",
  "swedish",
]);

/** E-Hentai's short and plural namespace aliases, by the full namespace name
 *  its tags carry. */
const EHENTAI_NAMESPACE_ALIASES: Record<string, string> = {
  artists: "artist",
  a: "artist",
  groups: "group",
  g: "group",
  parodies: "parody",
  p: "parody",
  characters: "character",
  c: "character",
  languages: "language",
  l: "language",
  lang: "language",
  f: "female",
  m: "male",
  x: "mixed",
  o: "other",
};

function ehentaiNamespace(name: string): string {
  const lower = name.toLowerCase();
  return EHENTAI_NAMESPACE_ALIASES[lower] ?? lower;
}

/** A configured ban: `namespace:value` bans only that namespace; a bare
 *  value (namespace null) bans the tag in any namespace. */
interface EhentaiBan {
  namespace: string | null;
  value: string;
}

function ehentaiBans(): EhentaiBan[] {
  const raw = getDownloaderSettings().ehentaiBannedTags;
  const seen = new Set<string>();
  const bans: EhentaiBan[] = [];
  for (const entry of raw) {
    const tag = entry.trim();
    const match = /^([a-z]+):(.*)$/i.exec(tag);
    // Aliases (`f:`) map to the full name (`female:`) the tags carry.
    const namespace = match ? ehentaiNamespace(match[1]) : null;
    const value = match
      ? match[2].replace(/["$]/g, "").trim()
      : tag.replace(/"/g, "");
    if (!value) continue;
    const key = `${namespace ?? ""}:${value.toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    bans.push({ namespace, value });
  }
  return bans;
}

function ehentaiBannedTerms(): string[] {
  // E-Hentai negates a term with a leading '-'. A namespaced ban uses the
  // exact tag syntax shared filters use; a bare multi-word ban is quoted so
  // the whole phrase is negated, not one of its words.
  return ehentaiBans().map(({ namespace, value }) =>
    namespace
      ? `-${namespace}:"${value}$"`
      : value.includes(" ")
        ? `-"${value}"`
        : `-${value}`
  );
}

interface CompiledSearch {
  /** The site's own query text (f_search). */
  queryText: string;
  /** Requested language, including the English default; null means unrestricted. */
  language: string | null;
}

// E-Hentai's long artist namespace needs a quoted value (artist:mana
// returns no matches where artist:"mana" and a:mana both match).
const quoteArtists = (text: string): string =>
  text.replace(
    /"[^"]*"|(^|\s)((?:[-~])?(?:weak:)?(?:artist|a)):([^\s"]+)/gi,
    (whole, space: string, namespace: string, value: string) =>
      namespace ? `${space}${namespace}:"${value}"` : whole
  );

function compileSearch(
  query: string,
  requestedLanguage?: string
): CompiledSearch {
  const base = quoteArtists((query ?? "").trim());
  const terms = ehentaiBannedTerms();
  const languageName = requestedLanguage?.trim().toLowerCase();
  // Preserve explicit native language searches; normal searches default to
  // English. E-Hentai has no f_lang parameter.
  const languageTerms = ehentaiLanguageTerms(base);
  const language =
    languageName || (languageTerms.length ? "all" : EHENTAI_DEFAULT_LANGUAGE);
  if (!EHENTAI_LANGUAGES.has(language))
    throw new EhentaiUpstreamError(
      "This E-Hentai search language is not supported.",
      "parse"
    );
  const nativeLanguage =
    languageTerms.length === 1 && !languageTerms[0].startsWith("~")
      ? languageTerms[0]
          .replace(/^(?:weak:)?(?:language|lang|l):/i, "")
          .replace(/["$]/g, "")
          .toLowerCase()
      : null;
  const preferredLanguage =
    language !== "all"
      ? language
      : nativeLanguage &&
          nativeLanguage !== "all" &&
          EHENTAI_LANGUAGES.has(nativeLanguage)
        ? nativeLanguage
        : null;
  const queryText = [
    base,
    ...terms.map(quoteArtists),
    ...(language === "all" ? [] : [`language:${language}$`]),
  ]
    .filter(Boolean)
    .join(" ");
  return { queryText, language: preferredLanguage };
}

function buildListUrl(site: EhentaiSite, compiled: CompiledSearch): URL {
  const url = new URL("https://e-hentai.org/");
  url.hostname = ehentaiHost(site);
  const params = url.searchParams;
  params.set("f_search", compiled.queryText);
  params.set("f_cats", SEARCH_CATEGORY_MASK);
  // A saved account may prefer a different display mode. Request a known
  // table layout so the response is independent of that preference.
  params.set("inline_set", "dm_l");
  return url;
}

// ---------------- list page parsing ----------------

export interface EhentaiListGallery {
  gid: string;
  token: string;
  title: string;
  coverUrl: string | null;
  language: string | null;
  pageCount: number | null;
  uploadedAt: string | null;
}

export interface EhentaiListPage {
  galleries: EhentaiListGallery[];
  /** Absolute URL of the "Next" continuation, when the list has more pages. */
  nextUrl: string | null;
}

/** Unlike util's stripTags, joins the text around tags and keeps whitespace. */
const stripTags = (html: string): string =>
  decodeHtmlEntities(html.replace(/<[^>]*>/g, ""));

// Attribute and element patterns are compiled once per name, not per call:
// a gallery page runs these thousands of times. Attribute patterns are
// non-global (stateless exec); element patterns are global but only used
// synchronously with an explicit lastIndex reset.
const attributePatterns = new Map<string, RegExp>();
const elementTagPatterns = new Map<string, RegExp>();

function htmlAttribute(tag: string, name: string): string | null {
  let pattern = attributePatterns.get(name);
  if (!pattern) {
    pattern = new RegExp(
      `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)')`,
      "i"
    );
    attributePatterns.set(name, pattern);
  }
  const match = pattern.exec(tag);
  return match ? decodeHtmlEntities(match[1] ?? match[2]) : null;
}

function parseUploadedAt(raw: string | null): string | null {
  if (!raw) return null;
  // "2026-11-15 12:34 +0900" or "... -0500"; site-local time with offset.
  const m =
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?\s*([+-])(\d{2})(\d{2})$/.exec(
      raw.trim()
    );
  if (!m) return null;
  const [, y, mo, d, h, mi, s, sign, oh, omi] = m;
  const date = new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +(s ?? "0")));
  date.setUTCMinutes(
    date.getUTCMinutes() - (sign === "+" ? 1 : -1) * (+oh * 60 + +omi)
  );
  return date.toISOString();
}

/** Parse the site's compact table (.itg), explicitly requested by buildListUrl.
 * A known empty-search message is required when there is no table: a search
 * form alone must not hide upstream errors or future markup changes. */
export function parseEhentaiListPage(
  html: string,
  baseUrl: string,
  preferredLanguage: string | null = null
): EhentaiListPage {
  let nextUrl: string | null = null;
  for (const anchor of html.matchAll(/<a\b[^>]*>/gi)) {
    if (!["unext", "dnext"].includes(htmlAttribute(anchor[0], "id") ?? ""))
      continue;
    const href = htmlAttribute(anchor[0], "href");
    if (href) {
      nextUrl = new URL(href, baseUrl).toString();
      break;
    }
  }
  const table =
    /<table\b[^>]*\bclass\s*=\s*(["'])[^"']*\bitg\b[^"']*\1[^>]*>([\s\S]*?)<\/table>/i.exec(
      html
    );
  if (!table) {
    const hasSearch = /<input\b[^>]*\bname\s*=\s*["']f_search["']/i.test(html);
    if (
      hasSearch &&
      /No hits found|No unfiltered results|No matches were found/i.test(
        stripTags(html)
      )
    )
      return { galleries: [], nextUrl: null };
    throw new EhentaiUpstreamError(
      "The E-Hentai list response did not contain a gallery table.",
      "parse"
    );
  }

  const galleries: EhentaiListGallery[] = [];
  const seen = new Set<string>();
  for (const row of table[2].matchAll(/<tr\b[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const cells = row[1];
    if (!/<td\b/i.test(cells)) continue; // header row
    const titleMatch =
      /<(?:div|span)\b[^>]*\bclass\s*=\s*(["'])[^"']*\bglink\b[^"']*\1[^>]*>([\s\S]*?)<\/(?:div|span)>/i.exec(
        cells
      );
    // Public list pages insert advertising rows between gallery rows.
    if (
      !titleMatch &&
      /<td\b[^>]*\bclass\s*=\s*(["'])[^"']*\bitd\b[^"']*\1/i.test(cells)
    )
      continue;
    let identity: ReturnType<typeof parseEhentaiGalleryUrl> = null;
    for (const anchor of cells.matchAll(/<a\b[^>]*>/gi)) {
      const href = htmlAttribute(anchor[0], "href");
      if (href)
        identity = parseEhentaiGalleryUrl(new URL(href, baseUrl).toString());
      if (identity) break;
    }
    if (!identity || !titleMatch || !stripTags(titleMatch[2]).trim()) {
      throw new EhentaiUpstreamError(
        "The E-Hentai gallery table contained an unrecognized result.",
        "parse"
      );
    }
    if (seen.has(identity.canonicalId)) continue;
    seen.add(identity.canonicalId);
    let coverUrl: string | null = null;
    for (const image of cells.matchAll(/<img\b[^>]*>/gi)) {
      const src =
        htmlAttribute(image[0], "data-src") ?? htmlAttribute(image[0], "src");
      if (src && /^https:\/\//i.test(src)) {
        coverUrl = src;
        break;
      }
    }
    const languages = [
      ...cells.matchAll(/\btitle\s*=\s*["']language:([^"']+)["']/gi),
    ]
      .map((m) => m[1].trim())
      .filter((value) => EHENTAI_LANGUAGES.has(value.toLowerCase()));
    const language =
      languages.find((value) => value.toLowerCase() === preferredLanguage) ??
      languages[0] ??
      null;
    const pages = />\s*(\d+) pages\s*</i.exec(cells)?.[1];
    const posted = /\bid\s*=\s*["']posted_\d+["'][^>]*>([^<]+)/i.exec(
      cells
    )?.[1];
    galleries.push({
      gid: identity.gid,
      token: identity.token,
      title: stripTags(titleMatch[2]).trim(),
      coverUrl,
      language: language ? decodeHtmlEntities(language).trim() : null,
      pageCount: pages ? Number(pages) : null,
      // List timestamps are UTC and omit the explicit offset.
      uploadedAt: posted ? parseUploadedAt(`${posted.trim()} +0000`) : null,
    });
  }

  return { galleries, nextUrl };
}

// ---------------- gdata hydration ----------------

/** A gallery's tags, each beside its namespace, with the named kinds apart. */
interface TagFields {
  tags: string[];
  tagNamespaces: (string | undefined)[];
  artists: string[];
  groups: string[];
  parodies: string[];
  characters: string[];
}

function tagFields(
  entries: Iterable<{ namespace?: string; value: string }>
): TagFields {
  const fields: TagFields = {
    tags: [],
    tagNamespaces: [],
    artists: [],
    groups: [],
    parodies: [],
    characters: [],
  };
  for (const { namespace, value } of entries) {
    const name = value.trim();
    if (!name) continue;
    fields.tags.push(name);
    fields.tagNamespaces.push(namespace);
    if (namespace === "artist") fields.artists.push(name);
    else if (namespace === "group") fields.groups.push(name);
    else if (namespace === "parody") fields.parodies.push(name);
    else if (namespace === "character") fields.characters.push(name);
  }
  return fields;
}

interface GdataHydration extends TagFields {
  titleAlt?: string;
  language: string | null;
  pageCount: number | null;
  uploadedAt: string | null;
}

function hydrateFromGdata(
  entries: EhentaiGdataEntry[] | null,
  gid: string,
  token: string,
  preferredLanguage: string | null
): GdataHydration | null {
  if (!entries) return null;
  const entry = entries.find(
    (e) => e.gid === gid && e.token === token.toLowerCase()
  );
  if (!entry || entry.error) return null;
  const uploadedTs = gdataNumber(entry, "posted");
  const uploadedDate = uploadedTs === null ? null : new Date(uploadedTs * 1000);
  const uploadedAt =
    uploadedDate && Number.isFinite(uploadedDate.getTime())
      ? uploadedDate.toISOString()
      : null;
  const languages = entry.tags.filter(
    (t) =>
      t.namespace === "language" &&
      EHENTAI_LANGUAGES.has(t.value.trim().toLowerCase())
  );
  return {
    titleAlt:
      decodeHtmlEntities(entry.fields.get("title_jpn") ?? "").trim() ||
      undefined,
    language:
      languages.find((t) => t.value.trim().toLowerCase() === preferredLanguage)
        ?.value ??
      languages[0]?.value ??
      null,
    pageCount: gdataNumber(entry, "filecount"),
    uploadedAt,
    ...tagFields(entry.tags),
  };
}

// A gallery's gdata answer, reused briefly so a repeated lookup skips the API
// lane's gap. Only answers for the gallery itself are kept: per-gallery
// errors and unreadable responses are asked again next time.
const gdataCache = new BoundedTtlCache<EhentaiGdataEntry>({
  ttlMs: 5 * 60_000,
  maxEntries: 500,
});
const gdataKey = (gid: string, token: string): string =>
  `${gid}:${token.toLowerCase()}`;

/** Forget every cached gdata answer, so the next lookup asks the API again. */
export function clearEhentaiGdataCache(): void {
  gdataCache.clear();
}

/**
 * One gdata request's outcome for one gallery: the entries the host answered
 * for it (possibly its own error entry), or the error an unreadable response
 * stands for. A failed request rejects instead.
 */
type GdataAnswer = EhentaiGdataEntry[] | EhentaiUpstreamError;

// Galleries whose gdata request is under way, so an overlapping lookup waits
// for that answer instead of asking again (and waiting out another API gap).
const gdataInflight = new Map<string, Promise<GdataAnswer>>();

/** Ask gdata for up to 25 galleries, sharing the answer with every lookup
 *  that wants one of them while it is in flight. */
function requestGdata(
  chunk: Array<{ gid: string; token: string }>,
  signal?: AbortSignal
): Array<Promise<GdataAnswer>> {
  const request = (async (): Promise<
    EhentaiGdataEntry[] | EhentaiUpstreamError
  > => {
    const response = await ehentaiApiPost(
      {
        method: "gdata",
        gidlist: chunk.map((i) => [Number(i.gid), i.token]),
        namespace: 1,
      },
      { signal }
    );
    const batch = parseEhentaiGdata(response.body);
    if (!batch)
      return (
        temporaryBan(response.body) ??
        new EhentaiUpstreamError(
          "The E-Hentai gallery metadata host returned an unexpected response.",
          "unavailable"
        )
      );
    for (const entry of batch)
      if (!entry.error && entry.gid && entry.token)
        gdataCache.set(gdataKey(entry.gid, entry.token), entry);
    return batch;
  })();
  return chunk.map((item) => {
    const key = gdataKey(item.gid, item.token);
    const answer = request.then((batch) =>
      batch instanceof Error ? batch : batch.filter((e) => e.gid === item.gid)
    );
    gdataInflight.set(key, answer);
    void answer
      .catch(() => undefined)
      .finally(() => {
        if (gdataInflight.get(key) === answer) gdataInflight.delete(key);
      });
    return answer;
  });
}

/**
 * Bounded gdata batches (namespace=1 = namespaced tags) for the galleries
 * not answered from the cache or by a request already in flight. Missing or
 * failed entries fall back to list-page metadata without dropping galleries,
 * unless the metadata is required: then a batch the metadata host refused,
 * did not answer or answered unreadably fails the read. An entry the host
 * answered with its own error is an answer either way. A gallery whose shared
 * request was cancelled by its other caller is asked again here.
 */
async function fetchGdataBatch(
  items: Array<{ gid: string; token: string }>,
  signal?: AbortSignal,
  required = false
): Promise<EhentaiGdataEntry[] | null> {
  if (!items.length) return null;
  const entries: EhentaiGdataEntry[] = [];
  const missing: typeof items = [];
  const shared: Array<{
    item: (typeof items)[number];
    answer: Promise<GdataAnswer>;
  }> = [];
  for (const item of items) {
    const key = gdataKey(item.gid, item.token);
    const cached = gdataCache.get(key);
    const inflight = cached ? undefined : gdataInflight.get(key);
    if (cached) entries.push(cached);
    else if (inflight) shared.push({ item, answer: inflight });
    else missing.push(item);
  }
  const take = (answer: GdataAnswer): void => {
    if (!(answer instanceof Error)) entries.push(...answer);
    else if (required) throw answer;
  };
  const tolerate = (error: unknown): void => {
    if (
      required ||
      !(error instanceof EhentaiUpstreamError) ||
      !["timeout", "unavailable", "rate-limited"].includes(error.kind)
    )
      throw error;
  };
  for (let start = 0; start < missing.length; start += 25) {
    const answers = requestGdata(missing.slice(start, start + 25), signal);
    try {
      for (const answer of answers) take(await answer);
    } catch (error) {
      tolerate(error);
    }
  }
  const askAgain: typeof items = [];
  for (const { item, answer } of shared) {
    try {
      take(await awaitWithSignal(answer, signal));
    } catch (error) {
      // The other lookup was cancelled, not this one.
      if (
        error instanceof Error &&
        error.name === "AbortError" &&
        !signal?.aborted
      )
        askAgain.push(item);
      else tolerate(error);
    }
  }
  if (askAgain.length)
    entries.push(
      ...((await fetchGdataBatch(askAgain, signal, required)) ?? [])
    );
  return entries;
}

// ---------------- search result assembly ----------------

/** Drop results carrying a banned tag: a namespaced ban matches only that
 *  namespace, a bare ban matches the tag name in any namespace. */
function applyBans<
  T extends { tags: string[]; tagNamespaces?: (string | undefined)[] },
>(items: T[]): T[] {
  const bare = new Set<string>();
  const namespaced = new Set<string>();
  for (const { namespace, value } of ehentaiBans()) {
    const name = value.toLowerCase();
    if (namespace) namespaced.add(`${namespace}:${name}`);
    else bare.add(name);
  }
  if (!bare.size && !namespaced.size) return items;
  return items.filter((item) => {
    for (let i = 0; i < item.tags.length; i++) {
      const tag = item.tags[i].toLowerCase();
      const namespace = item.tagNamespaces?.[i]?.toLowerCase();
      if (bare.has(tag) || (namespace && namespaced.has(`${namespace}:${tag}`)))
        return false;
    }
    return true;
  });
}

async function buildSearchResults(
  page: EhentaiListPage,
  site: EhentaiSite,
  limit: number,
  language: string | null,
  signal?: AbortSignal,
  requireMetadata = false
): Promise<DoujinSearchResult[]> {
  const chunk = page.galleries.slice(0, limit);
  if (!chunk.length) return [];
  const hydration = await fetchGdataBatch(
    chunk.map((g) => ({ gid: g.gid, token: g.token })),
    signal,
    requireMetadata
  );
  const results: DoujinSearchResult[] = chunk.map((g) => {
    const hydrated = hydrateFromGdata(hydration, g.gid, g.token, language);
    const tags = hydrated?.tags ?? [];
    const artists = hydrated?.artists ?? [];
    return {
      source: "ehentai",
      site,
      galleryId: `${g.gid}-${g.token}`,
      title: g.title,
      titleAlt: hydrated?.titleAlt,
      groups: hydrated?.groups,
      coverUrl: g.coverUrl ?? undefined,
      language: hydrated?.language ?? g.language ?? undefined,
      tags,
      artists,
      tagNamespaces: tags.length ? hydrated?.tagNamespaces : undefined,
      pageCount: hydrated?.pageCount ?? g.pageCount ?? undefined,
      url: ehentaiGalleryUrl(site, g.gid, g.token),
      uploadedAt: hydrated?.uploadedAt ?? g.uploadedAt ?? undefined,
    };
  });
  // The upstream query applies the language restriction. Also reject known
  // mismatches in the response, while retaining results with unavailable metadata.
  return applyBans(
    results.filter(
      (result) =>
        !language ||
        !result.language ||
        result.language.trim().toLowerCase() === language
    )
  );
}

// ---------------- direct gallery lookup ----------------

async function fetchGalleryGdata(
  { gid, token }: EhentaiGalleryIdentity,
  signal?: AbortSignal
) {
  const entries = (await fetchGdataBatch([{ gid, token }], signal, true)) ?? [];
  const entry = entries.find((e) => e.gid === gid && e.token === token);
  const hydrated = hydrateFromGdata(entries, gid, token, null);
  if (!entry || !hydrated)
    throw new EhentaiUpstreamError(
      "The E-Hentai gallery is unavailable or was removed.",
      "unavailable",
      404
    );
  return { entry, hydrated };
}

/** A pasted gallery URL or canonical ID resolves directly through gdata. */
async function directGalleryLookup(
  query: string,
  accountSite: EhentaiSite,
  signal?: AbortSignal
): Promise<DoujinSearchResult[] | null> {
  const ref = ehentaiDescriptor.parseGalleryReference(query, { bareId: true });
  const id = ref ? parseEhentaiGalleryId(ref.galleryId) : null;
  if (!ref || !id) return null;
  const site = ref.site ?? accountSite;
  const { entry, hydrated } = await fetchGalleryGdata(id, signal);
  const thumb = entry.fields.get("thumb");
  return [
    {
      source: "ehentai",
      site,
      galleryId: id.canonicalId,
      title: decodeHtmlEntities(entry.fields.get("title") ?? "").trim(),
      titleAlt: hydrated.titleAlt,
      groups: hydrated.groups,
      coverUrl: thumb?.startsWith("https://") ? thumb : undefined,
      language: hydrated.language ?? undefined,
      tags: hydrated.tags,
      artists: hydrated.artists,
      tagNamespaces: hydrated.tags.length ? hydrated.tagNamespaces : undefined,
      pageCount: hydrated.pageCount ?? undefined,
      url: ehentaiGalleryUrl(site, id.gid, id.token),
      uploadedAt: hydrated.uploadedAt ?? undefined,
    },
  ];
}

// ---------------- list pages ----------------

/** Validate that a continued list URL is still the same search on the same
 *  family host — never follow a foreign continuation. */
function validateContinuationUrl(
  nextUrl: string,
  site: EhentaiSite,
  compiled: CompiledSearch
): boolean {
  try {
    const url = new URL(nextUrl);
    if (url.protocol !== "https:" || url.hostname !== ehentaiHost(site))
      return false;
    if (
      url.port ||
      url.username ||
      url.password ||
      url.pathname !== "/" ||
      url.hash
    )
      return false;
    if (url.searchParams.get("f_search") !== compiled.queryText) return false;
    // The site omits inline_set in its Next link; restore the display mode on
    // fetch instead of requiring a parameter it does not return.
    return true;
  } catch {
    return false;
  }
}

const SESSION_REJECTED =
  "The E-Hentai session was rejected. Re-test or re-save the account in Settings → Sources.";

/** Fetch a family page's HTML. A login form and a ban notice count as the
 *  failures they stand for; `texts` words a refused or missing page. */
async function fetchFamilyPage(
  url: string,
  options: EhentaiFetchOptions,
  texts: { denied?: string; gone?: string } = {}
): Promise<string> {
  const denied = texts.denied ?? SESSION_REJECTED;
  let page: Awaited<ReturnType<typeof ehentaiFetchText>>;
  try {
    page = await ehentaiFetchText(url, options);
  } catch (error) {
    if (!(error instanceof EhentaiUpstreamError)) throw error;
    const text =
      error.kind === "denied"
        ? denied
        : error.status === 404
          ? texts.gone
          : undefined;
    throw text
      ? new EhentaiUpstreamError(
          text,
          error.kind,
          error.status,
          error.retryAfterMs
        )
      : error;
  }
  if (/login\.php/.test(page.finalUrl))
    throw new EhentaiUpstreamError(denied, "denied");
  const ban = temporaryBan(page.body);
  if (ban) throw ban;
  return page.body;
}

async function fetchListPage(
  site: EhentaiSite,
  url: string,
  session: EhentaiSessionInput,
  compiled: CompiledSearch,
  signal?: AbortSignal
): Promise<EhentaiListPage> {
  if (!validateContinuationUrl(url, site, compiled)) {
    throw new EhentaiUpstreamError(
      "The E-Hentai continuation link no longer matches this search.",
      "parse"
    );
  }
  const requestUrl = new URL(url);
  // Keep the restriction even if an upstream continuation omits the mask.
  requestUrl.searchParams.set("f_cats", SEARCH_CATEGORY_MASK);
  requestUrl.searchParams.set("inline_set", "dm_l");
  let html: string;
  try {
    html = await fetchFamilyPage(requestUrl.toString(), {
      site,
      session,
      signal,
      headers: { Referer: `https://${ehentaiHost(site)}/` },
    });
  } catch (error) {
    if (
      !(error instanceof EhentaiUpstreamError) ||
      error.kind === "denied" ||
      error.kind === "banned"
    )
      throw error;
    const { status, retryAfterMs } = error;
    // A limit E-Hentai reported stays what it is: a caller that sends many
    // searches stops on it, where it would retry an outage.
    if (error.kind === "rate-limited")
      throw new EhentaiUpstreamError(
        "E-Hentai is rate-limiting searches. Try again in a few minutes.",
        "rate-limited",
        status,
        retryAfterMs
      );
    if (error.kind === "quota")
      throw new EhentaiUpstreamError(
        "The E-Hentai quota is exhausted for this account.",
        "quota",
        status,
        retryAfterMs
      );
    throw new EhentaiUpstreamError(
      "The E-Hentai search host is unavailable right now.",
      error.kind === "timeout" ? "timeout" : "unavailable",
      status,
      retryAfterMs
    );
  }
  return parseEhentaiListPage(html, url, compiled.language);
}

/**
 * E-Hentai answers a banned address with a short plain notice in place of the
 * page ("Your IP address has been temporarily banned for excessive pageloads…
 * The ban expires in 59 minutes and 36 seconds"). Only the duration is taken
 * from the notice, and only when it reads as one.
 */
function temporaryBan(body: string): EhentaiUpstreamError | null {
  const notice = body.slice(0, 1000);
  if (!/Your IP address has been temporarily banned/i.test(notice)) return null;
  const lasts =
    /The ban expires in (\d+ (?:day|hour|minute|second)s?(?:(?:,| and|, and) \d+ (?:day|hour|minute|second)s?)*)/i.exec(
      notice
    )?.[1];
  return new EhentaiUpstreamError(
    `E-Hentai has temporarily banned this IP address for sending too many requests.${lasts ? ` The ban ends in ${lasts}.` : ""}`,
    "banned"
  );
}

// ---------------- paged search ----------------

/** One compiled search's walked list-page sequence: its filtered rows in
 *  site order and the continuation link the walk resumes from. */
interface PagedWalk {
  /** The account (site and session) and compiled search the walk reads. */
  account: ResolvedSession;
  compiled: CompiledSearch;
  /**
   * Whether a read fails when a row's metadata could not be asked for. Such a
   * walk holds no row without it, so it is kept apart from the walks that
   * keep those rows.
   */
  requireMetadata: boolean;
  rows: DoujinSearchResult[];
  /** Gallery ids already read, so a list that shifts between site pages
   *  never repeats a row. */
  seen: Set<string>;
  /** The next list page to read; null once the walk reached the end. */
  nextUrl: string | null;
  /**
   * The list page being read right now, shared by concurrent requests, and
   * the signal of the request that started the read.
   */
  loading: { read: Promise<void>; signal?: AbortSignal } | null;
}

// Short-lived and bounded like Hitomi's paged-search cache: a few searches,
// five minutes (the web's search cache), and a cap on retained rows.
const pagedWalks = new BoundedTtlCache<PagedWalk>({
  ttlMs: 5 * 60_000,
  maxEntries: 4,
  maxWeight: 20_000,
  weight: (walk) => walk.rows.length,
});

/** The cached walk for this search, or a fresh one from the first list page. */
function pagedWalk(
  account: ResolvedSession,
  compiled: CompiledSearch,
  requireMetadata: boolean
): PagedWalk {
  const { site, revision } = account;
  // The query text includes the bans.
  const key = JSON.stringify([
    site,
    revision,
    compiled.queryText,
    requireMetadata,
  ]);
  const cached = pagedWalks.get(key);
  if (cached) return cached;
  const walk: PagedWalk = {
    account,
    compiled,
    requireMetadata,
    rows: [],
    seen: new Set(),
    nextUrl: buildListUrl(site, compiled).toString(),
    loading: null,
  };
  pagedWalks.set(key, walk);
  return walk;
}

/**
 * Extend the walk by its next list page, sharing one read between concurrent
 * requests, then bound the rows the cache retains by dropping the least
 * recently used other walks.
 *
 * The read carries the signal of the request that started it, so cancelling
 * that request also ends its wait on the pacing gate. A request that joined
 * the read stops waiting when its own signal aborts, and returns without a
 * new page when the read ended because its starter was cancelled: its caller
 * finds the walk where it was and reads again.
 */
async function advancePagedWalk(
  walk: PagedWalk,
  signal?: AbortSignal
): Promise<void> {
  const loading = (walk.loading ??= {
    signal,
    read: readNextListPage(walk, signal)
      .then(() => pagedWalks.trim(walk))
      .finally(() => {
        walk.loading = null;
      }),
  });
  try {
    await awaitWithSignal(loading.read, signal);
  } catch (error) {
    signal?.throwIfAborted();
    if (loading.signal?.aborted) return;
    throw error;
  }
}

/** Read the walk's next list page through the family pacing gate, applying
 *  the language check and bans to its rows. A failed read leaves the walk
 *  where it was, so the next request retries the same continuation. */
async function readNextListPage(
  walk: PagedWalk,
  signal?: AbortSignal
): Promise<void> {
  const url = walk.nextUrl;
  if (url === null) return;
  const { account, compiled } = walk;
  const page = await fetchListPage(
    account.site,
    url,
    account.session,
    compiled,
    signal
  );
  const fresh = page.galleries.filter((g) => !walk.seen.has(g.gid));
  const rows = await buildSearchResults(
    { galleries: fresh, nextUrl: page.nextUrl },
    account.site,
    fresh.length,
    compiled.language,
    signal,
    walk.requireMetadata
  );
  for (const g of fresh) walk.seen.add(g.gid);
  walk.rows.push(...rows);
  // Follow only the site's own link for this search; never invent a page.
  walk.nextUrl =
    page.galleries.length &&
    page.nextUrl &&
    page.nextUrl !== url &&
    validateContinuationUrl(page.nextUrl, account.site, compiled)
      ? page.nextUrl
      : null;
}

// ---------------- getGallery: info page + lazy page refs ----------------

interface ParsedGalleryInfo extends TagFields {
  title: string;
  titleAlt: string | null;
  series: string | null;
  language: string | null;
  category: string | null;
  uploadedAt: string | null;
  /** Total image count reported by the gallery, across thumbnail pages. */
  pageCount: number;
  /** Ordered viewer-page references (/s/<page-token>/<gid>-<page-number>). */
  pageRefs: string[];
  nextUrl: string | null;
  /** Ordered preview thumbnail URLs (public static hosts). */
  coverUrl: string | null;
}

/** Extract a known element while retaining nested elements with the same tag. */
function htmlElementById(
  html: string,
  id: string
): { inner: string; tag: string } | null {
  for (const open of html.matchAll(
    /<([a-z][a-z0-9]*)\b[^>]*\bid\s*=[^>]*>/gi
  )) {
    if (htmlAttribute(open[0], "id") !== id) continue;
    const tagName = open[1].toLowerCase();
    let tags = elementTagPatterns.get(tagName);
    if (!tags) {
      tags = new RegExp(`<\\/?${tagName}\\b[^>]*>`, "gi");
      if (elementTagPatterns.size < 64) elementTagPatterns.set(tagName, tags);
    }
    tags.lastIndex = open.index + open[0].length;
    let depth = 1;
    let tag: RegExpExecArray | null;
    while ((tag = tags.exec(html))) {
      if (tag[0].startsWith("</")) depth--;
      else if (!tag[0].endsWith("/>")) depth++;
      if (depth === 0)
        return {
          inner: html.slice(open.index + open[0].length, tag.index),
          tag: open[0],
        };
    }
    return null;
  }
  return null;
}

const VIEWER_PATH_RE = /^\/s\/([0-9a-f]{10})\/([1-9]\d{0,9})-([1-9]\d{0,5})$/i;

function viewerReference(
  raw: string,
  baseUrl: string
): { url: string; gid: string; page: number; token: string } | null {
  try {
    const url = new URL(raw, baseUrl);
    const parts = isEhentaiViewerUrl(url)
      ? VIEWER_PATH_RE.exec(url.pathname)
      : null;
    if (!parts) return null;
    const [, token, gid, page] = parts;
    return { url: url.toString(), gid, page: Number(page), token };
  } catch {
    return null;
  }
}

export function parseEhentaiGalleryPage(
  html: string,
  baseUrl: string,
  thumbsOnly = false
): ParsedGalleryInfo {
  const title = htmlElementById(html, "gn");
  if (!title || !stripTags(title.inner).trim())
    throw new EhentaiUpstreamError(
      "The E-Hentai gallery page did not contain gallery metadata (unavailable or expunged?).",
      "parse"
    );
  const info: ParsedGalleryInfo = {
    title: stripTags(title.inner).trim(),
    titleAlt: null,
    series: null,
    language: null,
    category: null,
    uploadedAt: null,
    ...tagFields([]),
    pageCount: 0,
    pageRefs: [],
    nextUrl: null,
    coverUrl: null,
  };

  const details = htmlElementById(html, "gdd");
  const fields = new Map<string, string>();
  for (const row of (details?.inner ?? "").matchAll(
    /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
  )) {
    const cells = [...row[1].matchAll(/<td\b[^>]*>([\s\S]*?)<\/td>/gi)];
    if (cells.length === 2)
      fields.set(
        stripTags(cells[0][1]).trim().replace(/:$/, ""),
        stripTags(cells[1][1]).trim()
      );
  }
  // The reader allocates one URL per page. Bound the reported length to
  // the same six digits that viewer references can address.
  info.pageCount = Number(
    /^(\d{1,6}) pages?$/.exec(fields.get("Length") ?? "")?.[1] ?? 0
  );
  if (!Number.isSafeInteger(info.pageCount) || info.pageCount < 1)
    throw new EhentaiUpstreamError(
      "The E-Hentai gallery did not report a valid page count.",
      "parse"
    );

  if (!thumbsOnly) {
    const alt = htmlElementById(html, "gj");
    if (alt) info.titleAlt = stripTags(alt.inner).trim() || null;
    const category = htmlElementById(html, "gdc");
    if (category) info.category = stripTags(category.inner).trim() || null;
    info.language =
      fields
        .get("Language")
        ?.replace(/\s+(?:TR|RW)\b.*$/, "")
        .trim() || null;
    const posted = fields.get("Posted");
    info.uploadedAt = posted ? parseUploadedAt(`${posted} +0000`) : null;

    const tagBlock = htmlElementById(html, "taglist");
    if (tagBlock) {
      const tags: { namespace: string; value: string }[] = [];
      for (const anchor of tagBlock.inner.matchAll(
        /<a\b([^>]*)>[\s\S]*?<\/a>/gi
      )) {
        const href = htmlAttribute(
          anchor[0].slice(0, anchor[0].indexOf(">") + 1),
          "href"
        );
        if (!href || !htmlAttribute(anchor[1], "id")?.startsWith("ta_"))
          continue;
        let value: string;
        try {
          const url = new URL(href, baseUrl);
          if (!url.pathname.startsWith("/tag/")) continue;
          value = decodeURIComponent(url.pathname.slice(5).replace(/\+/g, " "));
        } catch {
          continue;
        }
        const colon = value.indexOf(":");
        if (colon < 1) continue;
        tags.push({
          namespace: value.slice(0, colon),
          value: value.slice(colon + 1),
        });
      }
      Object.assign(info, tagFields(tags));
    }
    info.series = info.parodies[0] ?? null;
    const cover = htmlElementById(html, "gd1");
    const coverUrl = cover
      ? /url\(\s*['"]?(https:\/\/[^\s)'"<>]+)/i.exec(cover.inner)?.[1]
      : null;
    if (coverUrl) info.coverUrl = decodeHtmlEntities(coverUrl);
  }

  // Thumbnails can be CSS sprites: the viewer href identifies each page;
  // the sprite itself must never become a full-page preview image.
  const thumbBlock = htmlElementById(html, "gdt");
  if (!thumbBlock)
    throw new EhentaiUpstreamError(
      "The E-Hentai gallery page did not contain the image list.",
      "parse"
    );
  let lastNumber = 0;
  for (const anchor of thumbBlock.inner.matchAll(/<a\b[^>]*>/gi)) {
    const href = htmlAttribute(anchor[0], "href");
    const ref = href ? viewerReference(href, baseUrl) : null;
    if (
      !ref ||
      (lastNumber > 0 && ref.page !== lastNumber + 1) ||
      ref.page > info.pageCount
    ) {
      throw new EhentaiUpstreamError(
        "The E-Hentai image list is incomplete or out of order; the gallery cannot be resolved safely.",
        "parse"
      );
    }
    lastNumber = ref.page;
    info.pageRefs.push(ref.url);
  }
  if (!info.pageRefs.length)
    throw new EhentaiUpstreamError(
      "The E-Hentai gallery has no resolvable image pages.",
      "parse"
    );
  for (const table of html.matchAll(/<table\b([^>]*)>([\s\S]*?)<\/table>/gi)) {
    if (
      !htmlAttribute(table[1], "class")
        ?.split(/\s+/)
        .some((c) => c === "ptt" || c === "ptb")
    )
      continue;
    for (const anchor of table[2].matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a>/gi)) {
      if (stripTags(anchor[2]).trim() !== ">") continue;
      const href = htmlAttribute(anchor[1], "href");
      if (href) info.nextUrl = new URL(href, baseUrl).toString();
    }
    if (info.nextUrl) break;
  }
  return info;
}

// Opening a gallery, reading nearby pages and starting a download can all
// need the same sheet. Keep only validated sheets, scoped to the site and
// account revision. A download alone does not populate the preview cache.
const previewSheets = new ProviderLookupCache<ParsedGalleryInfo>({
  maxEntries: 128,
  ttlMs: 20 * 60_000,
});

/** Read through the requested preview page, or the entire list for a download. */
async function readGallery(
  idOrUrl: string,
  preview?: { page: number; signal?: AbortSignal }
) {
  const { site: accountSite, session, revision } = currentSession();
  const fromUrl = parseEhentaiGalleryUrl(idOrUrl);
  const identity = fromUrl ?? parseEhentaiGalleryId(idOrUrl);
  if (!identity)
    throw new EhentaiUpstreamError(
      "Not a valid E-Hentai gallery URL or id.",
      "parse"
    );
  const site: EhentaiSite = fromUrl?.site ?? accountSite;
  const url = ehentaiGalleryUrl(site, identity.gid, identity.token);

  const refs: string[] = [];
  let info: ParsedGalleryInfo | undefined;
  for (let sheet = 0; ; sheet++) {
    const pageUrl = sheet === 0 ? url : `${url}?p=${sheet}`;
    const offset = refs.length;
    const total = info?.pageCount;
    const load = async (signal?: AbortSignal) => {
      const page = parseEhentaiGalleryPage(
        await fetchFamilyPage(
          pageUrl,
          {
            site,
            session,
            signal,
            preview: !!preview,
            headers: { Referer: url },
          },
          {
            denied:
              "The E-Hentai session could not open this gallery. Re-test the account in Settings → Sources.",
            gone: "The E-Hentai gallery is unavailable or was removed.",
          }
        ),
        pageUrl,
        sheet > 0
      );
      if (total !== undefined && page.pageCount !== total)
        throw new EhentaiUpstreamError(
          "The E-Hentai gallery changed while its image list was loading. Try again.",
          "parse"
        );
      for (const [index, raw] of page.pageRefs.entries()) {
        const ref = viewerReference(raw, url);
        if (
          !ref ||
          ref.gid !== identity.gid ||
          new URL(ref.url).hostname !== ehentaiHost(site) ||
          ref.page !== offset + index + 1
        )
          throw new EhentaiUpstreamError(
            "The E-Hentai image list is incomplete or out of order; the gallery cannot be resolved safely.",
            "parse"
          );
      }
      if (offset + page.pageRefs.length < page.pageCount) {
        if (!page.nextUrl)
          throw new EhentaiUpstreamError(
            "The E-Hentai image list is incomplete; the gallery cannot be resolved safely.",
            "parse"
          );
        if (page.nextUrl !== `${url}?p=${sheet + 1}`)
          throw new EhentaiUpstreamError(
            "The E-Hentai thumbnail continuation does not match this gallery.",
            "parse"
          );
      }
      return page;
    };
    const key = `${revision}:${pageUrl}:${offset}:${total ?? ""}`;
    const page =
      preview || previewSheets.has(key)
        ? await previewSheets.getOrLoad(key, load, { signal: preview?.signal })
        : await load();
    info ??= page;
    refs.push(...page.pageRefs);
    if (preview && preview.page > info.pageCount)
      throw new EhentaiUpstreamError("No such E-Hentai page.", "parse");
    if (refs.length >= (preview?.page ?? info.pageCount)) break;
  }
  const meta = galleryMetadata(info, site, identity, url);
  return { meta, refs, session };
}

function galleryMetadata(
  info: ParsedGalleryInfo,
  site: EhentaiSite,
  identity: EhentaiGalleryIdentity,
  url: string
) {
  return {
    source: "ehentai" as const,
    site,
    galleryId: identity.canonicalId,
    title: info.title,
    titleAlt: info.titleAlt ?? undefined,
    isAdult: info.category !== null && info.category.toLowerCase() !== "non-h",
    series: info.series ?? undefined,
    coverUrl: info.coverUrl ?? undefined,
    language: info.language ?? undefined,
    tags: info.tags,
    tagNamespaces: info.tagNamespaces,
    artists: info.artists,
    groups: info.groups,
    parodies: info.parodies,
    characters: info.characters,
    pageCount: info.pageCount,
    url,
    uploadedAt: info.uploadedAt ?? undefined,
  };
}

/** Resolve a deferred preview to the same validated viewer URL a download uses. */
export async function ehentaiPreviewRef(
  url: string,
  page: number,
  signal?: AbortSignal
) {
  const { refs } = await readGallery(url, { page, signal });
  return refs[page - 1];
}

// ---------------- tag suggestions ----------------

const SUGGEST_NAMESPACES = new Set([
  "artist",
  "group",
  "parody",
  "character",
  "language",
  "female",
  "male",
  "mixed",
  "other",
  "cosplayer",
  "reclass",
  "tag",
]);
const SUGGEST_MAX = 25;

// Typing, refocusing and backspacing repeat the same prefixes: answer them
// for five minutes without another turn on the 3-second API gate, and let
// concurrent identical lookups share one request. Keyed by site and account
// revision so a re-saved account never sees the old account's answers.
// Failures and aborts are never cached.
const tagSuggestionCache = new ProviderLookupCache<DoujinSuggestion[]>({
  ttlMs: 5 * 60_000,
  maxEntries: 256,
});

/** One native tag completion request, parsed (up to `SUGGEST_MAX`). */
async function readTagSuggestions(
  text: string,
  namespace: string | null,
  site: EhentaiSite,
  session: EhentaiSessionInput,
  signal?: AbortSignal
): Promise<DoujinSuggestion[]> {
  const response = await ehentaiTagSuggestions(text, {
    site,
    session,
    signal,
    maxWaitMs: 2500,
  });
  const data = parseJson(response.body);
  if (data === undefined)
    throw new EhentaiUpstreamError(
      "E-Hentai tag suggestions could not be read.",
      "parse"
    );
  // An API error is a failed lookup, not "no tags": it must not be cached.
  if (isRecord(data) && data.error !== undefined)
    throw new EhentaiUpstreamError(
      "E-Hentai tag suggestions are unavailable right now.",
      "unavailable"
    );
  if (
    !data ||
    typeof data !== "object" ||
    !("tags" in data) ||
    !data.tags ||
    typeof data.tags !== "object"
  )
    return [];
  const out: DoujinSuggestion[] = [];
  for (const rawTag of Object.values(data.tags)) {
    if (!isRecord(rawTag)) continue;
    const tag = rawTag;
    if (
      typeof tag.ns !== "string" ||
      typeof tag.tn !== "string" ||
      !tag.tn.trim() ||
      tag.tn.includes('"')
    )
      continue;
    if (namespace && namespace !== "tag" && tag.ns !== namespace) continue;
    out.push({
      source: "ehentai",
      type: tag.ns,
      name: tag.tn,
      filter: `${tag.ns}:"${tag.tn}$"`,
    });
    if (out.length >= SUGGEST_MAX) break;
  }
  return out;
}

// ---------------- provider ----------------

export const ehentaiProvider: DoujinProvider = {
  ...descriptorIdentity(ehentaiDescriptor),

  async suggest(query, limit = 10, _context, signal, options) {
    const raw = query.trim().replace(/^[-~]/, "");
    const field = /^([a-z]+):(.*)$/is.exec(raw);
    const namespace = field ? ehentaiNamespace(field[1]) : null;
    if (namespace && !SUGGEST_NAMESPACES.has(namespace)) return [];
    const prefix = (field ? field[2] : raw).replace(/^"|"$/g, "").trim();
    if (!namespace && prefix.length < 2) return [];
    const { site, revision, session } = currentSession();
    const text = namespace ? `${namespace}:${prefix}` : prefix;
    const key = `${site}:${revision}:${text}`;
    // A caller with a deadline skips a lookup it could not start in time,
    // without queueing for (and so delaying the next) API turn.
    if (!tagSuggestionCache.has(key))
      ensureStartsWithinBudget(options?.waitBudgetMs, () =>
        getEhentaiGate().api.estimatedWaitMs()
      );
    const suggestions = await tagSuggestionCache.getOrLoad(
      key,
      (shared) => readTagSuggestions(text, namespace, site, session, shared),
      { signal }
    );
    return suggestions.slice(0, Math.min(SUGGEST_MAX, Math.max(1, limit)));
  },

  async search(query, limit = 25, _sort, opts) {
    const { site, session } = currentSession();
    const direct = await directGalleryLookup(query, site);
    if (direct) return direct;
    const compiled = compileSearch(query, opts?.language);
    const url = buildListUrl(site, compiled).toString();
    const page = await fetchListPage(site, url, session, compiled);
    return buildSearchResults(
      page,
      site,
      Math.min(Math.max(1, limit), LIST_PAGE_LIMIT),
      compiled.language
    );
  },

  async searchChunk(query, from, limit, opts, signal) {
    const { site, session } = currentSession();
    const direct = await directGalleryLookup(query, site, signal);
    if (direct) return { items: direct, next: null };
    const compiled = compileSearch(query, opts?.language);
    const wanted = Math.min(Math.max(1, limit), LIST_PAGE_LIMIT);
    let galleries = from?.buffer ?? [];
    let nextUrl = from?.nextUrl ?? null;
    if (!galleries.length) {
      const page = await fetchListPage(
        site,
        nextUrl ?? buildListUrl(site, compiled).toString(),
        session,
        compiled,
        signal
      );
      galleries = page.galleries;
      nextUrl = page.nextUrl;
    }
    const chunk = galleries.slice(0, wanted);
    const buffer = galleries.slice(wanted);
    const exhausted =
      !buffer.length &&
      (nextUrl === null || !validateContinuationUrl(nextUrl, site, compiled));
    return {
      items: await buildSearchResults(
        { galleries: chunk, nextUrl },
        site,
        chunk.length,
        compiled.language,
        signal
      ),
      next: exhausted ? null : { nextUrl, buffer },
    };
  },

  /**
   * Offset paging over a cached walk of the site's list pages. A later offset
   * follows continuation links in order. The total is exact once the walk
   * reaches the last site page; until then it is a lower bound one past the
   * loaded rows (as on nHentai artist listings), so a next page is offered.
   */
  async searchPage(query, offset, limit, _sort, opts) {
    const account = currentSession();
    const signal = opts?.signal;
    const direct = await directGalleryLookup(query, account.site, signal);
    if (direct) return { items: offset ? [] : direct, total: direct.length };
    const walk = pagedWalk(
      account,
      compileSearch(query),
      opts?.requireMetadata === true
    );
    const end = offset + limit;
    while (walk.rows.length < end && walk.nextUrl !== null) {
      signal?.throwIfAborted();
      await advancePagedWalk(walk, signal);
    }
    return {
      items: walk.rows.slice(offset, end),
      total: walk.nextUrl === null ? walk.rows.length : walk.rows.length + 1,
    };
  },

  /**
   * `~` asks for any of the terms it marks, and a query has one such group, so
   * it holds the artists and each marking gets its own query. The second leaves
   * out what the first finds by its tag. Probed 2026-12-24: see "What the probe
   * saw" in docs/architecture.md. The short namespaces leave room for artists.
   */
  uncensoredArtistsQueries(artists, language) {
    const either = artists.length > 1 ? "~" : "";
    const names = artists.map((name) => `${either}a:${ehentaiExactTag(name)}`);
    const rest = [`l:${ehentaiExactTag(language)}`, ...names].join(" ");
    const queries = [`uncensored ${rest}`, `decensored -o:uncensored$ ${rest}`];
    // Banned tags are added to the query, so they take their share.
    return queries.every(
      (query) =>
        Buffer.byteLength(compileSearch(query).queryText) <= QUERY_MAX_LENGTH
    )
      ? queries
      : null;
  },

  async getGalleryMetadata(idOrUrl) {
    const { site: accountSite } = currentSession();
    const fromUrl = parseEhentaiGalleryUrl(idOrUrl);
    const id = fromUrl ?? parseEhentaiGalleryId(idOrUrl);
    if (!id)
      throw new EhentaiUpstreamError(
        "Not a valid E-Hentai gallery URL or id.",
        "parse"
      );
    const { entry, hydrated } = await fetchGalleryGdata(id);
    const title = decodeHtmlEntities(entry.fields.get("title") ?? "").trim();
    if (!title || !hydrated.pageCount)
      throw new EhentaiUpstreamError(
        "The E-Hentai gallery did not report a valid title and page count.",
        "parse"
      );
    // The search filter offers a subset of the site's language tags. Duplicate
    // review also needs languages outside that list, such as Turkish.
    const language = entry.tags
      .find(
        ({ namespace, value }) =>
          namespace === "language" &&
          !["translated", "rewrite"].includes(value.trim().toLowerCase())
      )
      ?.value.trim();
    return {
      source: "ehentai",
      site: fromUrl?.site ?? accountSite,
      galleryId: id.canonicalId,
      title,
      titleAlt: hydrated.titleAlt,
      groups: hydrated.groups,
      artists: hydrated.artists,
      language: language || undefined,
      tags: hydrated.tags,
      pageCount: hydrated.pageCount,
    };
  },

  async getGalleryPreview(idOrUrl, signal) {
    const { meta, refs } = await readGallery(idOrUrl, { page: 1, signal });
    return { ...meta, firstPages: refs };
  },

  async getGallery(idOrUrl) {
    const { meta, refs, session } = await readGallery(idOrUrl);
    const { site, url } = meta;
    const reloadTokens = new Map<number, string>();
    const resolveViewerPage = async (
      index: number,
      opts?: { forceRefresh?: boolean; signal?: AbortSignal }
    ): Promise<{ viewerUrl: string; imageUrl: string } | null> => {
      const ref = refs[index];
      if (!ref) return null;
      let viewerUrl = ref;
      if (opts?.forceRefresh) {
        const nl = reloadTokens.get(index);
        if (nl) viewerUrl = `${ref}?nl=${encodeURIComponent(nl)}`;
      }
      const html = await fetchFamilyPage(
        viewerUrl,
        { site, session, signal: opts?.signal, headers: { Referer: url } },
        {
          gone: "The E-Hentai image page is unavailable (the gallery page no longer exists).",
        }
      );
      const imageUrl = parseEhentaiViewerImage(html, viewerUrl);
      const nextNl = parseEhentaiReloadToken(html);
      if (nextNl) reloadTokens.set(index, nextNl);
      return { viewerUrl, imageUrl };
    };

    const gallery: DoujinGallery = {
      ...meta,
      pages: refs,
      requestHeaders: { Referer: url },
      downloadPage: async (index, destPath, opts) => {
        const resolved = await resolveViewerPage(index, {
          forceRefresh: opts.forceRefresh,
          signal: opts.signal,
        });
        if (!resolved)
          throw new EhentaiUpstreamError(
            `Page ${index + 1} could not be resolved to a downloadable URL.`,
            "parse"
          );
        const { format, bytes } = await fetchEhentaiImage(resolved.imageUrl, {
          destPath,
          referer: resolved.viewerUrl,
          signal: opts.signal,
          onAttemptStart: opts.onAttemptStart,
          onBytes: opts.onProgress,
        });
        return { bytes, ext: format };
      },
    };
    return gallery;
  },
};

// ---------------- media proxy lane ----------------
// Viewer refs are resolved through the gated, session-aware client, and image
// bytes come only from the URL the viewer page exposed (magic-byte checked, no
// cookies on image hosts), so quota or denial HTML is never published.

/** True for an exact family-host viewer reference (`/s/<page-token>/<gid>-N`). */
export function isEhentaiViewerUrl(url: URL): boolean {
  return (
    url.protocol === "https:" &&
    !url.port &&
    !url.username &&
    !url.password &&
    !url.search &&
    !url.hash &&
    (url.hostname === "e-hentai.org" || url.hostname === "exhentai.org") &&
    VIEWER_PATH_RE.test(url.pathname)
  );
}

/** Only the primary viewer image is downloadable; navigation icons and the
 * original-image purchase link are deliberately excluded. */
export function parseEhentaiViewerImage(
  html: string,
  viewerUrl: string
): string {
  if (
    /exceeded your image viewing limits|image limit has been reached|quota exceeded/i.test(
      stripTags(html)
    )
  ) {
    throw new EhentaiUpstreamError(
      "The E-Hentai image quota is exhausted for this account.",
      "quota",
      509
    );
  }
  for (const image of html.matchAll(/<img\b[^>]*\bid\s*=[^>]*>/gi)) {
    if (htmlAttribute(image[0], "id") !== "img") continue;
    const src = htmlAttribute(image[0], "src");
    if (!src) break;
    const url = URL.parse(src, viewerUrl);
    if (!url) break;
    if (url.hostname === "ehgt.org" && url.pathname === "/g/509.gif") {
      throw new EhentaiUpstreamError(
        "The E-Hentai image quota is exhausted for this account.",
        "quota",
        509
      );
    }
    if (url.protocol !== "https:" || url.username || url.password) break;
    return url.toString();
  }
  throw new EhentaiUpstreamError(
    "The E-Hentai viewer page did not expose its primary image (quota or error page?).",
    "parse"
  );
}

/** Extract the viewer's H@H node-switch token from `nl('<token>')`, if present. */
export function parseEhentaiReloadToken(html: string): string | null {
  const match = /\bnl\(\s*['"]([0-9a-zA-Z-]{1,64})['"]\s*\)/.exec(html);
  return match ? match[1] : null;
}

/** Resolve one viewer reference to validated image bytes (media proxy only).
 *  Throws EhentaiUpstreamError with a user-safe message on any failure.
 *  Aborting `signal` gives up its place on the request gate. */
export async function ehentaiPreviewBytes(
  viewerUrl: string,
  signal?: AbortSignal
): Promise<{ buf: Buffer; type: string }> {
  const url = new URL(viewerUrl);
  const site = ehentaiSiteForHost(url.hostname);
  if (!site || !isEhentaiViewerUrl(url))
    throw new EhentaiUpstreamError(
      "Not a valid E-Hentai viewer reference.",
      "parse"
    );
  const { session } = currentSession();
  const html = await fetchFamilyPage(viewerUrl, {
    site,
    session,
    signal,
    preview: true,
    headers: { Referer: `https://${ehentaiHost(site)}/` },
  });
  const imageUrl = parseEhentaiViewerImage(html, viewerUrl);
  // Previews are small: validate and return them straight from memory (the
  // media route owns the only on-disk copy, its L2 cache).
  const { format, buf } = await fetchEhentaiImageBuffer(imageUrl, {
    referer: viewerUrl,
    maxBytes: PREVIEW_MAX_BYTES,
    signal,
  });
  return { buf, type: IMAGE_CONTENT_TYPES[format] };
}

/** Matches the media proxy's per-response cap. */
const PREVIEW_MAX_BYTES = 20 * 1024 * 1024;
