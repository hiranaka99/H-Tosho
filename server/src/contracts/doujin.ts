/**
 * Shared JSON-safe doujinshi contracts.
 *
 * Single definition of the registered Doujin Providers, the E-Hentai family
 * sites, and the public search / unified-search DTOs. Pure module:
 * no settings, HTTP, DB, or provider imports — every value here is
 * serializable and deterministic so routes, queue rows, and the (mirrored)
 * web DTOs validate the same shapes. Server-only request machinery (cookies,
 * live page resolvers, provider closures) lives in the downloader
 * implementation, never here.
 */
import {
  anyOf,
  arrayOf,
  isBoolean,
  isNumber,
  isOneOf,
  isString,
  isStringArray,
  literal,
  nullable,
  objectOf,
  oneOf,
  optional,
  type Guard,
} from "./guards.js";

// ---------------------------------------------------------------------------
// Registered sources
// ---------------------------------------------------------------------------

/** The three logical download providers. E-Hentai and ExHentai are two sites
 *  within the single `ehentai` provider — never a fourth source. */
export const DOUJIN_SOURCES = ["hitomi", "nhentai", "ehentai"] as const;

export type DoujinSource = (typeof DOUJIN_SOURCES)[number];

/** Runtime guard for untrusted input (client payloads, persisted rows). */
export function isDoujinSource(value: unknown): value is DoujinSource {
  return isOneOf(DOUJIN_SOURCES, value);
}

/** A persisted source column; a value outside the registered sources is corrupt data and throws. */
export function parseDoujinSource(value: unknown): DoujinSource {
  return oneOf(DOUJIN_SOURCES, value, "doujin source");
}

// ---------------------------------------------------------------------------
// E-Hentai family identity
// ---------------------------------------------------------------------------

/** The two access sites of the single `ehentai` logical provider. */
export const EHENTAI_SITES = ["e-hentai", "exhentai"] as const;

export type EhentaiSite = (typeof EHENTAI_SITES)[number];

export function isEhentaiSite(value: unknown): value is EhentaiSite {
  return (
    typeof value === "string" &&
    (EHENTAI_SITES as readonly string[]).includes(value)
  );
}

const EHENTAI_HOSTS: Record<EhentaiSite, string> = {
  "e-hentai": "e-hentai.org",
  exhentai: "exhentai.org",
};

export function ehentaiHost(site: EhentaiSite): string {
  return EHENTAI_HOSTS[site];
}

/** Exact-host lookup only — www, mirrors, subdomains, and lookalikes fail. */
export function ehentaiSiteForHost(host: string): EhentaiSite | null {
  const normalized = host.toLowerCase();
  for (const site of EHENTAI_SITES) {
    if (normalized === EHENTAI_HOSTS[site]) return site;
  }
  return null;
}

// Gallery identity and link parsing live in the E-Hentai descriptor
// (`doujinProviders/ehentai.ts`).

// ---------------------------------------------------------------------------
// Public result DTO
// ---------------------------------------------------------------------------

/**
 * Public (JSON) shape of one gallery search result — the fixed contract every
 * provider result is serialized into before crossing the API boundary.
 * Server-internal fields (page lists, live resolvers, request headers) never
 * appear here.
 */
export interface PublicDoujinSearchResult {
  source: DoujinSource;
  galleryId: string;
  title: string;
  titleAlt?: string;
  groups?: string[];
  coverUrl: string | null;
  language: string | null;
  tags: string[];
  artists: string[];
  pageCount: number | null;
  /** Canonical gallery URL (user-facing). */
  url: string | null;
  /** Upload/publish date, ISO 8601. */
  uploadedAt: string | null;
  /** E-Hentai family only: the actual site this result was found on. */
  site?: EhentaiSite;
  /** The artists and tags follow in a `details` event of the same stream. */
  detailsPending?: boolean;
}

function publicText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

/**
 * Coerce a provider result (a superset of the public fields) into the public
 * DTO. Returns null when the row does not name a registered source —
 * callers must not serialize unknown sources.
 */
export function toPublicSearchResult(r: {
  source: string;
  galleryId: string;
  title: string;
  titleAlt?: string;
  groups?: string[];
  coverUrl?: string | null;
  language?: string | null;
  tags?: string[];
  artists?: string[];
  pageCount?: number | null;
  url?: string | null;
  uploadedAt?: string | null;
  site?: string | null;
}): PublicDoujinSearchResult | null {
  if (
    !isDoujinSource(r.source) ||
    typeof r.galleryId !== "string" ||
    !r.galleryId.trim() ||
    typeof r.title !== "string"
  )
    return null;
  const out: PublicDoujinSearchResult = {
    source: r.source,
    galleryId: r.galleryId,
    title: r.title,
    ...(typeof r.titleAlt === "string" && r.titleAlt
      ? { titleAlt: r.titleAlt }
      : {}),
    ...(isStringArray(r.groups) && r.groups.length ? { groups: r.groups } : {}),
    coverUrl: publicText(r.coverUrl),
    language: publicText(r.language),
    tags: Array.isArray(r.tags)
      ? r.tags.filter((t) => typeof t === "string")
      : [],
    artists: Array.isArray(r.artists)
      ? r.artists.filter((a) => typeof a === "string")
      : [],
    pageCount:
      typeof r.pageCount === "number" &&
      Number.isFinite(r.pageCount) &&
      r.pageCount >= 0
        ? r.pageCount
        : null,
    url: publicText(r.url),
    uploadedAt: publicText(r.uploadedAt),
  };
  if (r.source === "ehentai" && isEhentaiSite(r.site)) out.site = r.site;
  return out;
}

// ---------------------------------------------------------------------------
// Bounded provider search seam (cursor chunks)
// ---------------------------------------------------------------------------

/** Opaque server-issued continuation cursor. Clients must never parse, log,
 *  or mutate it; it is bound server-side to query, options, site, and account
 *  revisions. */
export type SearchCursor = string;

/** One bounded chunk of provider results plus its continuation. */
export interface SearchChunk<T> {
  items: T[];
  nextCursor: SearchCursor | null;
  exhausted: boolean;
  /** The provider's exact total for the query, when it exposes one. */
  total?: number;
}

// ---------------------------------------------------------------------------
// Unified search DTOs
// ---------------------------------------------------------------------------

/** A parsed provider-agnostic search query (compiled per-provider by the
 *  aggregation service; the raw input is preserved for display/drafts). */
export interface CommonSearchQuery {
  /** Raw user input, verbatim. */
  raw: string;
  /** Plain keyword terms (ANDed across providers). */
  keywords: string[];
  /** Quoted phrases. */
  phrases: string[];
  /** Supported shared filters. */
  filters: Array<{
    namespace:
      | "artist"
      | "group"
      | "parody"
      | "character"
      | "language"
      | "tag"
      | "female"
      | "male";
    value: string;
  }>;
  /** Negated terms: `-term` for keywords, `{namespace, value}` for filters;
   *  `phrase` marks exact text rather than a keyword. */
  exclusions: Array<{
    namespace: string | null;
    value: string;
    phrase?: true;
  }>;
}

/** One real provider gallery inside a unified search entry. */
export interface GalleryVariant {
  source: DoujinSource;
  galleryId: string;
  /** E-Hentai family only: the site this variant was found on. */
  site?: EhentaiSite;
  title: string;
  titleAlt?: string;
  groups?: string[];
  coverUrl: string | null;
  url: string | null;
  artists: string[];
  language: string | null;
  pageCount: number | null;
  uploadedAt: string | null;
  /** 1-based rank within this provider's native result ordering. */
  providerPosition: number;
}

export const PROVIDER_LANE_STATUSES = [
  "searching", // still running (only in streamed progress events)
  "success", // results delivered; more may follow
  "exhausted", // provider returned all of its results
  "failed", // provider error (sanitized message)
  "unavailable", // provider temporarily unreachable
  "not-configured", // e.g. ExHentai selected but no valid session
  "rate-limited", // provider pacing/quota exhausted for this search
  "unsupported-query", // a shared filter cannot be represented without widening
  "not-applicable", // the input (e.g. another provider's gallery URL) does not apply
] as const;
export type ProviderLaneStatus = (typeof PROVIDER_LANE_STATUSES)[number];

export interface ProviderSearchStatus {
  source: DoujinSource;
  status: ProviderLaneStatus;
  /** Sanitized user-facing guidance: why a lane did not run or failed, or, on
   *  one that ran, how its results differ from the query. Never cookies,
   *  upstream bodies, or URLs carrying credentials. */
  message?: string;
  retryable: boolean;
  /** The provider-native query this lane ran, for lanes that searched and can
   *  be followed (Hitomi.la, nHentai). Watching from unified search adds one
   *  watched search per lane with this exact text. */
  watchQuery?: string;
}

/** One visible card: a stable group of strongly matched gallery variants.
 *  `entryId` is a display-group identity, never a queue gallery ID. */
export interface UnifiedSearchEntry {
  entryId: string;
  /** The variant the card renders by default — the first variant seen. */
  primary: PublicDoujinSearchResult;
  /** All known variants, including `primary`, in discovery order. */
  variants: GalleryVariant[];
}

/** One unified search response: new cards, in-place variant updates, and the
 *  continuation. `items` never repeats a delivered entry; a later duplicate
 *  arrives in `updates` for the existing `entryId`. */
export interface UnifiedSearchPage {
  items: UnifiedSearchEntry[];
  updates: UnifiedSearchEntry[];
  nextCursor: SearchCursor | null;
  hasMore: boolean;
  /** Unique galleries loaded across the whole session so far. */
  loadedUniqueCount: number;
  providers: ProviderSearchStatus[];
  /** Exact unique total — present only when every applicable lane is
   *  exhausted and deduplication covered their returned results. */
  totalUnique?: number;
}

/** One provider finished while the first page is still being assembled.
 *  `items` are new cards to append; `updates` add variants to cards sent
 *  earlier in the same stream. Lanes still running report `searching`. */
export interface UnifiedSearchProgress {
  items: UnifiedSearchEntry[];
  updates: UnifiedSearchEntry[];
  loadedUniqueCount: number;
  providers: ProviderSearchStatus[];
}

/** Artists and tags that arrived after their cards (`detailsPending`).
 *  `updates` replace the cards with the same `entryId`. A card that turned out
 *  to be another card's gallery joined it: its `entryId` is in `removed`. */
export interface UnifiedSearchDetails {
  updates: UnifiedSearchEntry[];
  removed: string[];
  loadedUniqueCount: number;
}

/** Newline-delimited events of a streamed page (`stream: true`): any number
 *  of `progress` (first page only), then exactly one `page` or `error`. The
 *  page repeats every item of the request. `details` can come at any point,
 *  and the stream stays open after the page while some are outstanding. */
export type UnifiedSearchStreamEvent =
  | ({ type: "progress" } & UnifiedSearchProgress)
  | { type: "page"; page: UnifiedSearchPage }
  | ({ type: "details" } & UnifiedSearchDetails)
  | { type: "error"; error: string; status: number; kind?: string };

const isPublicSearchResult: Guard<PublicDoujinSearchResult> = objectOf({
  source: isDoujinSource,
  galleryId: isString,
  title: isString,
  titleAlt: optional(isString),
  groups: optional(isStringArray),
  coverUrl: nullable(isString),
  language: nullable(isString),
  tags: isStringArray,
  artists: isStringArray,
  pageCount: nullable(isNumber),
  url: nullable(isString),
  uploadedAt: nullable(isString),
  site: optional(isEhentaiSite),
  detailsPending: optional(isBoolean),
});

const isGalleryVariant: Guard<GalleryVariant> = objectOf({
  source: isDoujinSource,
  galleryId: isString,
  site: optional(isEhentaiSite),
  title: isString,
  titleAlt: optional(isString),
  groups: optional(isStringArray),
  coverUrl: nullable(isString),
  url: nullable(isString),
  artists: isStringArray,
  language: nullable(isString),
  pageCount: nullable(isNumber),
  uploadedAt: nullable(isString),
  providerPosition: isNumber,
});

const isUnifiedSearchEntry: Guard<UnifiedSearchEntry> = objectOf({
  entryId: isString,
  primary: isPublicSearchResult,
  variants: arrayOf(isGalleryVariant),
});

const isProviderSearchStatus: Guard<ProviderSearchStatus> = objectOf({
  source: isDoujinSource,
  status: literal(...PROVIDER_LANE_STATUSES),
  message: optional(isString),
  retryable: isBoolean,
  watchQuery: optional(isString),
});

const progressFields = {
  items: arrayOf(isUnifiedSearchEntry),
  updates: arrayOf(isUnifiedSearchEntry),
  loadedUniqueCount: isNumber,
  providers: arrayOf(isProviderSearchStatus),
};

export const isUnifiedSearchPage: Guard<UnifiedSearchPage> = objectOf({
  ...progressFields,
  nextCursor: nullable(isString),
  hasMore: isBoolean,
  totalUnique: optional(isNumber),
});

export const isUnifiedSearchStreamEvent: Guard<UnifiedSearchStreamEvent> =
  anyOf(
    objectOf({ type: literal("progress"), ...progressFields }),
    objectOf({ type: literal("page"), page: isUnifiedSearchPage }),
    objectOf({
      type: literal("details"),
      updates: arrayOf(isUnifiedSearchEntry),
      removed: isStringArray,
      loadedUniqueCount: isNumber,
    }),
    objectOf({
      type: literal("error"),
      error: isString,
      status: isNumber,
      kind: optional(isString),
    })
  );
