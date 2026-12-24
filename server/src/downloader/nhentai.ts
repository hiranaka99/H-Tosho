import { execFile } from "node:child_process";
import { promisify } from "node:util";

import { getDownloaderSettings } from "../services/settings.js";
import { fetchJson, isGone, sleep } from "../lib/http.js";
import { GALLERY_TAG_LIMIT, keepsTag, toIsoDate } from "./util.js";
import { nhentaiDescriptor } from "../contracts/doujinProviders/nhentai.js";
import { offeredSort } from "../contracts/doujinProviders/index.js";
import {
  nhentaiArtistSearch,
  nhentaiAutocompleteQuery,
  nhentaiBannedTerm,
  nhentaiSearchQuery,
  nhentaiUncensoredArtistSearch,
} from "./nhentaiSearch.js";
import {
  descriptorIdentity,
  ensureStartsWithinBudget,
  ImagesGoneError,
  ImagesRefusedError,
  type DoujinDateEstimateOptions,
  type DoujinGallery,
  type DoujinProvider,
  type DoujinSearchPageOptions,
  type DoujinSearchResult,
  type DoujinSort,
  type DoujinSuggestion,
  type DoujinSuggestOptions,
  type ImageLimit,
  type SmallPage,
} from "./types.js";
import { pageSizeOf } from "../contracts/pageSize.js";
import { deleteOldest } from "../lib/collections.js";
import { createSlots } from "../lib/slots.js";
import {
  hasFields,
  isNonNegativeInteger,
  isNullableString,
  isPositiveId,
  isRecord,
  isStringArray,
  readField,
} from "../contracts/guards.js";

const execFileAsync = promisify(execFile);

/**
 * nHentai (nhentai.net) provider — uses the official v2 JSON API.
 *
 * Endpoints (see https://nhentai.net/api/v2/docs, spec: /api/v2/openapi.json):
 *   - `GET /api/v2/search?query=<q>&page=<n>`   -> PaginatedResponse<GalleryListItem>
 *   - `GET /api/v2/tags/artist/{slug}`          -> exact artist tag
 *   - `GET /api/v2/galleries/tagged?tag_id=...` -> exact artist's galleries
 *   - `GET /api/v2/galleries/{id}`              -> GalleryDetailResponse
 *   - `GET /api/v2/cdn`                         -> { image_servers, thumb_servers }
 *   - `GET /api/v2/tags/ids?ids=<csv>`          -> TagResponse[] (max 100 ids)
 *   - `POST /api/v2/tags/search`                -> TagResponse[] (autocomplete)
 *
 * Auth: the optional API key is sent as `Authorization: Key <key>` (the only
 * documented mechanism — see the openapi.json info description). Search rows
 * carry numeric `tag_ids` only, so they are batch-resolved to named tags via
 * `/api/v2/tags/ids` (cached for the process lifetime) before being mapped.
 *
 * The detail response returns relative media paths (`galleries/<mediaId>/<n>.<ext>`)
 * plus a typed `tags[]` array. Full-resolution images live on the rotating
 * `image_servers` (i1..i4.nhentai.net) and thumbnails on `thumb_servers`. We
 * cache the CDN config briefly and prefix each relative path with the first
 * available server, keeping the remaining image servers (then the thumbnail) as
 * per-page fallbacks.
 *
 * Documented rate limits per IP: search 10/min anonymous / 20/min with key,
 * gallery detail 20/min / 45/min, galleries listing 15/min / 30/min, tag
 * lookups 15/min, tag autocomplete 30/min. Every outbound call is serialized
 * through a shared client-side throttle (per-endpoint-class minimum interval,
 * see `nhentaiRateLimits`) tuned to the key tier, with adaptive slowdown plus
 * bounded retry-with-backoff on 429/5xx.
 */

/**
 * Client-side rate-limit knobs, per endpoint class, kept just under the
 * documented per-IP caps. Exported so tests can tighten them; mutate before
 * exercising the provider in tests to keep them fast. Without an API key the
 * tighter anonymous tier applies (see `anonIntervalMs`); with one, the key tier.
 */
export const nhentaiRateLimits = {
  /**
   * Key-tier minimum interval (ms): /api/v2/search (documented 20/min),
   * artist listings (30/min), gallery detail + CDN config (45/min), /api/v2/tags/ids batch lookups
   * (15/min, public), tag autocomplete (30/min, public).
   */
  intervalMs: {
    search: 3_200,
    listing: 2_200,
    gallery: 2_200,
    tags: 4_200,
    suggest: 2_200,
    // Its image server states no number. 200 in a few seconds were refused,
    // 1.8 a second for nine minutes were not (measured 2026-12-24).
    image: 550,
  } as Record<RateClass, number>,
  /**
   * Anonymous-tier minimum interval (ms): search 10/min, gallery detail
   * 20/min, artist listings 15/min. Tags/autocomplete endpoints are public (no key tiers), so the
   * key-tier intervals already satisfy them.
   */
  anonIntervalMs: {
    search: 6_200,
    listing: 4_200,
    gallery: 3_100,
    tags: 0,
    suggest: 0,
    image: 0,
  } as Record<RateClass, number>,
  /** Base delay for the first 429/5xx retry; doubles per attempt. */
  backoffBaseMs: 800,
  /** Max retries per request on 429/5xx before surfacing the failure. */
  maxRetries: 3,
  /** Minimum gap between any two requests, regardless of endpoint class. */
  minAnyGapMs: 250,
  /**
   * How long no image is compared after the image server refused one, and how
   * long background checks ask for no gallery details after those were refused. Going
   * on asking the image server turns the refusal into a temporary ban, which
   * was over after 12 minutes when measured; each refused detail request slows
   * down every other request to nHentai.
   */
  imagePauseMs: 15 * 60_000,
};

type RateClass =
  "search" | "listing" | "gallery" | "tags" | "suggest" | "image";

// Shared throttle state. Calls are serialized per RateClass so a long
// search/listing backoff never blocks gallery/tags/suggest lookups; the global
// minimum gap and the adaptive multiplier still apply across every class.
const throttleTails = new Map<RateClass, Promise<void>>();
let lastAnyAt = 0;
const lastByClass = new Map<RateClass, number>();
let throttleMultiplier = 1;
let last429At = 0;
/** After this long without a 429, the adaptive slowdown decays back to 1x. */
const THROTTLE_DECAY_MS = 5 * 60_000;
const THROTTLE_MULTIPLIER_MAX = 6;
/** Callers queued for (or sleeping until) their slot, per RateClass. */
const waitingByClass = new Map<RateClass, number>();

/** This RateClass's minimum interval for the current key tier, before slowdown. */
function classIntervalMs(cls: RateClass): number {
  return getApiKey()
    ? nhentaiRateLimits.intervalMs[cls]
    : Math.max(
        nhentaiRateLimits.intervalMs[cls],
        nhentaiRateLimits.anonIntervalMs[cls]
      );
}

/** Approximate wait (ms) before a new `acquireSlot(cls)` call would get its slot. */
function estimatedSlotWaitMs(cls: RateClass): number {
  const now = Date.now();
  const intervalMs = classIntervalMs(cls) * throttleMultiplier;
  const next = Math.max(
    lastAnyAt + nhentaiRateLimits.minAnyGapMs - now,
    (lastByClass.get(cls) ?? 0) + intervalMs - now,
    0
  );
  return next + (waitingByClass.get(cls) ?? 0) * intervalMs;
}

async function acquireSlot(
  cls: RateClass,
  signal?: AbortSignal
): Promise<void> {
  waitingByClass.set(cls, (waitingByClass.get(cls) ?? 0) + 1);
  const run = (throttleTails.get(cls) ?? Promise.resolve()).then(async () => {
    // A caller that gave up while queued must not consume a slot.
    signal?.throwIfAborted();
    // Re-check after every sleep: another RateClass may have fired meanwhile,
    // and the global gap must hold across classes. The final check and the
    // timestamp update run synchronously, so lanes cannot violate minAnyGapMs.
    for (;;) {
      if (
        throttleMultiplier > 1 &&
        Date.now() - last429At > THROTTLE_DECAY_MS
      ) {
        throttleMultiplier = 1;
      }
      const now = Date.now();
      const intervalMs = classIntervalMs(cls);
      const waitMs = Math.max(
        lastAnyAt + nhentaiRateLimits.minAnyGapMs - now,
        (lastByClass.get(cls) ?? 0) + intervalMs * throttleMultiplier - now
      );
      if (waitMs <= 0) break;
      await sleep(waitMs, signal);
    }
    const at = Date.now();
    lastAnyAt = at;
    lastByClass.set(cls, at);
    return undefined;
  });
  throttleTails.set(
    cls,
    run.then(
      () => undefined,
      () => undefined
    )
  );
  try {
    await run;
  } finally {
    waitingByClass.set(cls, (waitingByClass.get(cls) ?? 1) - 1);
  }
}

/**
 * fetchJson with the shared throttle applied plus bounded 429/5xx retry with
 * exponential backoff. Each 429 raises the adaptive multiplier (slowing every
 * subsequent call) so a sustained throttle backs off rather than hammering.
 * Non-2xx responses are returned as-is (raw mode) for callers to interpret.
 * `address` may be a function, asked once the first request may go out.
 */
async function throttledFetchJson(
  cls: RateClass,
  address: string | (() => string),
  init: RequestInit = {},
  timeoutMs = 15_000,
  maxRetries = nhentaiRateLimits.maxRetries
): Promise<{ status: number; data: unknown }> {
  const signal = init.signal ?? undefined;
  let url = typeof address === "string" ? address : null;
  for (let attempt = 0; ; attempt++) {
    await acquireSlot(cls, signal);
    url ??= typeof address === "string" ? address : address();
    const res = await fetchJson(url, init, timeoutMs, { raw: true });
    if (res.status === 429) {
      last429At = Date.now();
      throttleMultiplier = Math.min(
        throttleMultiplier * 1.5,
        THROTTLE_MULTIPLIER_MAX
      );
    }
    if ((res.status !== 429 && res.status < 500) || attempt >= maxRetries) {
      return { status: res.status, data: res.data ?? null };
    }
    await sleep(nhentaiRateLimits.backoffBaseMs * 2 ** attempt, signal);
  }
}

const BASE = "https://nhentai.net";
// nHentai asks clients to send a descriptive User-Agent ("AppName/version") so
// they can identify the traffic and reach out if needed — this also lowers the
// chance of being throttled.
const UA =
  "H-Tosho/1.0 (doujin downloader; https://github.com/hiranaka99/H-Tosho)";

/**
 * Resolve the optional nhentai.net API key (for higher rate limits) at request
 * time. The value configured in Settings wins; the NHENTAI_API_KEY env var is
 * used as a fallback so deployments can keep working without UI changes.
 */
function getApiKey(): string {
  try {
    const fromSettings = getDownloaderSettings().nhentaiApiKey?.trim();
    if (fromSettings) return fromSettings;
  } catch {
    // DB not ready yet — fall through to the env var.
  }
  return process.env.NHENTAI_API_KEY?.trim() || "";
}

/**
 * Build the nHentai query fragment that excludes every configured banned tag.
 * Returns a space-separated list of `-"<tag>"` terms (empty when nothing is set).
 *
 * nHentai's search grammar negates a term with a leading `-`. Quoting the name
 * makes multi-word tags (e.g. "big breasts") match as a single tag rather than
 * excluding anything containing either word. A direct gallery-ID lookup is an
 * explicit request, so banned tags only affect keyword/tag searches.
 */
function buildBannedExclusions(): string {
  let tags: unknown;
  try {
    tags = getDownloaderSettings().nhentaiBannedTags;
  } catch {
    return "";
  }
  if (!Array.isArray(tags)) return "";
  const seen = new Set<string>();
  const parts: string[] = [];
  for (const raw of tags) {
    const exclusion = nhentaiBannedTerm(String(raw ?? ""));
    if (!exclusion) continue;
    const key = exclusion.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    parts.push(exclusion);
  }
  return parts.join(" ");
}

function headers(): Record<string, string> {
  const h: Record<string, string> = {
    "User-Agent": UA,
    Accept: "application/json, text/html;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    Referer: `${BASE}/`,
  };
  const key = getApiKey();
  if (key) h.Authorization = `Key ${key}`;
  return h;
}

/** curl header args, mirroring headers() for the subprocess path. */
function curlAuthArgs(): string[] {
  const key = getApiKey();
  return key ? ["-H", `Authorization: Key ${key}`] : [];
}

// ---- CDN config cache -------------------------------------------------------

interface CdnConfig {
  imageServers: string[];
  thumbServers: string[];
}

let cdnCache: CdnConfig | null = null;
let cdnCacheAt = 0;
let cdnLoading: Promise<CdnConfig> | null = null;
// The server list rarely changes, and reloading it spends a throttled
// gallery slot. A page URL that 404s forces a refresh (resolvePageUrl), so a
// long reuse never strands a download on a retired server.
const CDN_TTL_MS = 3 * 60 * 60_000;

async function getCdn(forceRefresh = false): Promise<CdnConfig> {
  if (!forceRefresh && cdnCache && Date.now() - cdnCacheAt < CDN_TTL_MS)
    return cdnCache;
  if (cdnLoading) return cdnLoading;
  cdnLoading = fetchCdn();
  try {
    return await cdnLoading;
  } finally {
    cdnLoading = null;
  }
}

async function fetchCdn(): Promise<CdnConfig> {
  const res = await throttledFetchJson("gallery", `${BASE}/api/v2/cdn`, {
    headers: headers(),
  });
  const imageServers = readField(res.data, "image_servers");
  const thumbServers = readField(res.data, "thumb_servers");
  if (
    res.status !== 200 ||
    !isStringArray(imageServers) ||
    !imageServers.length
  ) {
    throw new Error("nHentai CDN config fetch failed");
  }
  cdnCache = {
    imageServers,
    thumbServers: isStringArray(thumbServers) ? thumbServers : [],
  };
  cdnCacheAt = Date.now();
  return cdnCache;
}

function joinServer(server: string | undefined, relPath: string): string {
  if (!server) return relPath.startsWith("http") ? relPath : "";
  const base = server.replace(/\/$/, "");
  return `${base}/${relPath.replace(/^\/+/, "")}`;
}

/**
 * A search row enriched with the pre-hydration metadata recommendations and
 * watched searches filter on. `DoujinSearchResult` only declares the common
 * subset; the extra fields ride along on the returned objects.
 */
interface NhentaiSearchRow extends DoujinSearchResult {
  series?: string;
  parodies?: string[];
  groups?: string[];
  characters?: string[];
  tagNamespaces?: (string | undefined)[];
}

// ---- search-row tag resolution ----------------------------------------------

/**
 * Search rows carry numeric `tag_ids` only. Resolve them to named tags via
 * `/api/v2/tags/ids` (max 100 ids per request, documented 15/min). The taxonomy
 * is stable, so results are cached for the process lifetime — repeated searches
 * and recommendation bursts mostly hit the cache instead of the API.
 */
const tagCache = new Map<number, ApiTag>();
const TAG_CACHE_MAX = 100_000;

/** Insert into a bounded cache, evicting only the oldest entry when full
 *  (never the whole cache, which would stampede the tag endpoints). */
function boundedSet<K, V>(
  cache: Map<K, V>,
  max: number,
  key: K,
  value: V
): void {
  cache.delete(key);
  while (cache.size >= max) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  cache.set(key, value);
}

function rememberTag(id: number, tag: ApiTag): void {
  boundedSet(tagCache, TAG_CACHE_MAX, id, tag);
}

function raceAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted)
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error("Aborted")
    );
  return new Promise<T>((resolve, reject) => {
    const onAbort = () =>
      reject(
        signal.reason instanceof Error ? signal.reason : new Error("Aborted")
      );
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
        return undefined;
      },
      (error: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

interface TagBatch {
  status: number;
  listed: ApiTag[] | null;
}
const TAG_BATCH_MAX = 100;
const tagInflight = new Map<number, Inflight<TagBatch>>();
/** The batch still waiting for its turn, which takes the ids of other lookups along. */
let waitingTagBatch: { ids: number[]; batch: Inflight<TagBatch> } | null = null;

/** The batch that looks up these ids: the one waiting for its turn when they fit, or a new one. */
function tagBatchFor(chunk: number[]): Inflight<TagBatch> {
  const waiting = waitingTagBatch;
  if (
    waiting &&
    !waiting.batch.ac.signal.aborted &&
    waiting.ids.length + chunk.length <= TAG_BATCH_MAX
  ) {
    waiting.ids.push(...chunk);
    for (const id of chunk) tagInflight.set(id, waiting.batch);
    return waiting.batch;
  }
  return startTagBatch([...chunk]);
}

/** Share the upstream answer, leaving failure policy to each caller. */
function startTagBatch(ids: number[]): Inflight<TagBatch> {
  const ac = new AbortController();
  const noLongerWaiting = () => {
    if (waitingTagBatch?.batch === batch) waitingTagBatch = null;
  };
  const promise = throttledFetchJson(
    "tags",
    () => {
      noLongerWaiting();
      return `${BASE}/api/v2/tags/ids?ids=${ids.join(",")}`;
    },
    { headers: headers(), signal: ac.signal }
  )
    .then(({ status, data }) => {
      const listed = status === 200 ? parseTagList(data) : null;
      for (const tag of listed ?? [])
        if (tag.id !== undefined && tag.name) rememberTag(tag.id, tag);
      return { status, listed };
    })
    .finally(() => {
      noLongerWaiting();
      for (const id of ids)
        if (tagInflight.get(id) === batch) tagInflight.delete(id);
    });
  const batch: Inflight<TagBatch> = { promise, ac, waiters: 0 };
  for (const id of ids) tagInflight.set(id, batch);
  waitingTagBatch = { ids, batch };
  return batch;
}

/**
 * The tags behind tag ids. A lookup nHentai refuses or answers unreadably
 * leaves its ids out, unless the tags are required: then it fails the read.
 */
async function resolveTags(
  ids: number[],
  signal?: AbortSignal,
  required = false
): Promise<Map<number, ApiTag>> {
  const out = new Map<number, ApiTag>();
  const unique = [...new Set(ids)];
  let next = 0;
  while (next < unique.length) {
    signal?.throwIfAborted();
    const batches = new Set<Inflight<TagBatch>>();
    const chunk: number[] = [];
    // Recheck the cache and active reads after each throttled batch.
    while (next < unique.length && chunk.length < TAG_BATCH_MAX) {
      const id = unique[next++];
      const cached = tagCache.get(id);
      const pending = tagInflight.get(id);
      if (cached) out.set(id, cached);
      else if (pending && !pending.ac.signal.aborted) batches.add(pending);
      else chunk.push(id);
    }
    if (chunk.length) batches.add(tagBatchFor(chunk));
    await Promise.all(
      [...batches].map(async (batch) => {
        const { status, listed } = await awaitInflight(batch, signal);
        if (!listed && required)
          throw new Error(`nHentai tag lookup failed (HTTP ${status})`);
        for (const tag of listed ?? [])
          if (tag.id !== undefined && tag.name) out.set(tag.id, tag);
      })
    );
  }
  return out;
}

// ---- tag taxonomy -----------------------------------------------------------

interface SplitTags {
  tags: string[];
  /** Parallel to `tags`: each tag's own search namespace (its nHentai type). */
  tagNamespaces: (string | undefined)[];
  artists: string[];
  characters: string[];
  /** Parody/series values (nHentai models a series as a `parody` tag). */
  parodies: string[];
  groups: string[];
  langTags: string[];
}

/** Split a typed nHentai `tags[]` array into the per-category lists we expose. */
function splitTags(apiTags: ApiTag[]): SplitTags {
  const out: SplitTags = {
    tags: [],
    tagNamespaces: [],
    artists: [],
    characters: [],
    parodies: [],
    groups: [],
    langTags: [],
  };
  for (const t of apiTags) {
    if (!t?.name) continue;
    const category = mapTagType(t.type);
    // Cap the flat tag list (the ComicInfo Tags field stays bounded), except
    // for a censorship tag; category lists stay uncapped — they are naturally
    // small.
    if (
      keepsTag(out.tags, GALLERY_TAG_LIMIT, category === "tag" ? t.name : null)
    ) {
      out.tags.push(t.name);
      out.tagNamespaces.push(category);
    }
    if (category === "artist") out.artists.push(t.name);
    else if (category === "character") out.characters.push(t.name);
    else if (category === "language") out.langTags.push(t.name);
    else if (category === "group") out.groups.push(t.name);
    else if (category === "parody" || category === "series")
      out.parodies.push(t.name);
  }
  return out;
}

// ---- tag taxonomy (type mapping) --------------------------------------------

/** Map an nHentai v2 tag `type` onto our normalized tag category. */
function mapTagType(type: string): string {
  const t = (type || "").trim().toLowerCase();
  if (!t) return "other";
  if (t === "artist" || t === "artists") return "artist";
  if (t === "character") return "character";
  if (t === "parody") return "parody";
  if (t === "group") return "group";
  if (t === "language") return "language";
  if (t === "series") return "series";
  if (t === "category") return "category";
  return t;
}

const KNOWN_LANGUAGES = [
  "english",
  "japanese",
  "chinese",
  "korean",
  "spanish",
  "german",
  "french",
  "italian",
  "russian",
  "polish",
  "portuguese",
  "dutch",
  "turkish",
  "vietnamese",
];

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

/** Pick a human language name from the gallery's typed tags. */
function detectLanguage(langTags: string[], title: string): string | undefined {
  for (const t of langTags) {
    const lower = t.toLowerCase();
    if (KNOWN_LANGUAGES.includes(lower)) return capitalize(lower);
  }
  // Fall back to a loose scan of the title.
  for (const lang of KNOWN_LANGUAGES) {
    if (title.toLowerCase().includes(lang)) return capitalize(lang);
  }
  return undefined;
}

/**
 * nhentai.net sits behind Cloudflare, which challenges Node's built-in fetch()
 * on POST endpoints ("Just a moment…" 403) but lets `curl` through. Run curl
 * directly to fetch tag autocomplete; returns a parsed tag array or null.
 */
async function fetchTagsViaCurl(
  request: TagSearchRequest,
  signal?: AbortSignal
): Promise<TagSearchAnswer | null> {
  const bin = process.platform === "win32" ? "curl.exe" : "curl";
  for (let attempt = 0; attempt < 2; attempt++) {
    // The server counts subprocess requests the same as in-process ones, so
    // the curl path goes through the shared throttle too.
    await acquireSlot("suggest", signal);
    try {
      const { stdout } = await execFileAsync(
        bin,
        [
          "-s",
          "-X",
          "POST",
          `${BASE}/api/v2/tags/search`,
          "-H",
          `User-Agent: ${UA}`,
          "-H",
          "Content-Type: application/json",
          "-H",
          "Accept: application/json",
          ...curlAuthArgs(),
          "--data",
          JSON.stringify(request),
        ],
        // `signal` kills the subprocess when the caller (a superseded
        // keystroke) gives up.
        { timeout: 8_000, signal }
      );
      const parsed = parseTagSearch(JSON.parse(stdout), request.limit);
      if (parsed) return parsed;
    } catch {
      // curl missing / non-zero exit / non-JSON (Cloudflare challenge) -> retry.
      signal?.throwIfAborted();
    }
    await sleep(300 * (attempt + 1), signal);
  }
  return null;
}

/**
 * Direct in-process POST to /api/v2/tags/search (Cloudflare usually waves
 * authenticated requests through). Returns the parsed tag array, or null when
 * the endpoint is unreachable/challenged — callers fall back to curl.
 */
async function postTagSearch(
  request: TagSearchRequest,
  signal?: AbortSignal
): Promise<TagSearchAnswer | null> {
  const res = await throttledFetchJson(
    "suggest",
    `${BASE}/api/v2/tags/search`,
    {
      method: "POST",
      headers: { ...headers(), "Content-Type": "application/json" },
      body: JSON.stringify(request),
      ...(signal ? { signal } : {}),
    }
  );
  return res.status === 200 ? parseTagSearch(res.data, request.limit) : null;
}

/** A `POST /api/v2/tags/search` request body. */
interface TagSearchRequest {
  query: string;
  type?: string;
  limit: number;
}

/** nHentai's tags for a prefix; `exhaustive` when it listed fewer than the limit. */
interface TagSearchAnswer {
  tags: ApiTag[];
  exhaustive: boolean;
}

/**
 * Short-lived autocomplete cache keyed by the exact request body: typing,
 * deleting, and retyping a prefix (or several open tabs) must not each cost a
 * rate-limited request or curl subprocess. Only successful lookups are cached.
 */
const SUGGEST_CACHE_TTL_MS = 5 * 60_000;
const SUGGEST_CACHE_MAX = 256;
interface SuggestCacheEntry extends TagSearchAnswer {
  at: number;
  request: TagSearchRequest;
}
const suggestCache = new Map<string, SuggestCacheEntry>();
interface Inflight<T> {
  promise: Promise<T>;
  ac: AbortController;
  waiters: number;
}
const suggestInflight = new Map<string, Inflight<ApiTag[] | null>>();

function awaitInflight<T>(
  entry: Inflight<T>,
  signal?: AbortSignal
): Promise<T> {
  entry.waiters++;
  if (signal?.aborted) {
    if (--entry.waiters === 0) entry.ac.abort();
    return Promise.reject(
      signal.reason instanceof Error ? signal.reason : new Error("Aborted")
    );
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (--entry.waiters === 0) entry.ac.abort();
      reject(
        signal?.reason instanceof Error ? signal.reason : new Error("Aborted")
      );
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    entry.promise.then(
      (value) => {
        if (settled) return undefined;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        entry.waiters--;
        resolve(value);
        return undefined;
      },
      (error: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onAbort);
        entry.waiters--;
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    );
  });
}

/** nHentai matches a tag when its name starts with the trimmed query, ignoring case. */
const tagPrefix = (query: string) => query.trim().toLowerCase();

/**
 * Answer `request` from a fresh cached answer that listed every tag for a
 * prefix of its query (in its namespace or across all of them), filtered and
 * ranked the way nHentai would: exact names first, then the cached
 * most-galleries-first order. Null when no cached answer covers it.
 */
function narrowCachedTags(request: TagSearchRequest): ApiTag[] | null {
  const prefix = tagPrefix(request.query);
  const now = Date.now();
  for (const [key, cached] of suggestCache) {
    if (
      !cached.exhaustive ||
      now - cached.at >= SUGGEST_CACHE_TTL_MS ||
      (cached.request.type && cached.request.type !== request.type) ||
      !prefix.startsWith(tagPrefix(cached.request.query))
    )
      continue;
    suggestCache.delete(key);
    suggestCache.set(key, cached);
    const matches = cached.tags.filter(
      (t) =>
        t.name.toLowerCase().startsWith(prefix) &&
        (!request.type || t.type === request.type)
    );
    const exact = (t: ApiTag) => t.name.toLowerCase() === prefix;
    return [
      ...matches.filter(exact),
      ...matches.filter((t) => !exact(t)),
    ].slice(0, request.limit);
  }
  return null;
}

async function searchTagsCached(
  request: TagSearchRequest,
  signal?: AbortSignal,
  waitBudgetMs?: number
): Promise<ApiTag[] | null> {
  signal?.throwIfAborted();
  const body = JSON.stringify(request);
  const hit = suggestCache.get(body);
  if (hit && Date.now() - hit.at < SUGGEST_CACHE_TTL_MS) {
    suggestCache.delete(body);
    suggestCache.set(body, hit);
    return hit.tags;
  }
  const narrowed = narrowCachedTags(request);
  if (narrowed) return narrowed;
  let entry = suggestInflight.get(body);
  // A caller with a deadline skips a lookup it could not start in time,
  // without queueing for (and so delaying the next) suggestion slot.
  if (!entry)
    ensureStartsWithinBudget(waitBudgetMs, () =>
      estimatedSlotWaitMs("suggest")
    );
  if (!entry) {
    const ac = new AbortController();
    const promise = (async () => {
      // With an API key, go straight through the official POST endpoint
      // (authenticated requests are usually waved through Cloudflare); without
      // one, Node's fetch() on POST endpoints gets challenged, so curl goes
      // first and the in-process POST is only the last resort.
      const answer: TagSearchAnswer | null = getApiKey()
        ? ((await postTagSearch(request, ac.signal)) ??
          (await fetchTagsViaCurl(request, ac.signal)))
        : ((await fetchTagsViaCurl(request, ac.signal)) ??
          (await postTagSearch(request, ac.signal)));
      if (answer)
        boundedSet(suggestCache, SUGGEST_CACHE_MAX, body, {
          at: Date.now(),
          request,
          ...answer,
        });
      else suggestCache.delete(body);
      return answer?.tags ?? null;
    })().finally(() => {
      if (suggestInflight.get(body) === entry) suggestInflight.delete(body);
    });
    entry = { promise, ac, waiters: 0 };
    suggestInflight.set(body, entry);
  }
  return awaitInflight(entry, signal);
}

// ---- API shapes -------------------------------------------------------------

interface ApiGalleryListItem {
  id: number;
  media_id?: string | number;
  english_title?: string | null;
  japanese_title?: string | null;
  thumbnail?: string | null;
  num_pages?: number;
  tag_ids?: number[];
}

interface ApiSearchResponse {
  result: ApiGalleryListItem[];
  /** Total number of pages for this query (1-based). */
  num_pages: number;
  /** Fixed page size as served by the API (25 live-observed; the search endpoint has no `limit` parameter). */
  per_page?: number;
  /** Total matching galleries. */
  total?: number;
  /** Result rows dropped because they were not gallery rows with a numeric id. */
  rejectedRows: number;
}

interface ApiTag {
  id?: number;
  type: string;
  name: string;
  slug?: string;
  url?: string;
  count?: number;
}

interface ApiPage {
  number: number;
  path: string;
  thumbnail?: string;
  /** The size of the page itself, in pixels. */
  width?: number;
  height?: number;
}

interface ApiGalleryDetail {
  media_id?: string | number;
  title?: {
    english?: string | null;
    japanese?: string | null;
    pretty?: string | null;
  };
  cover?: { path?: string } | string | null;
  thumbnail?: { path?: string } | string | null;
  scanlator?: string | null;
  num_pages?: number;
  tags?: ApiTag[];
  pages?: ApiPage[];
  /** Upload date as unix seconds. */
  upload_date?: number;
}

/** A tag nHentai identified by id, such as an artist or language looked up by slug. */
interface KnownTag extends ApiTag {
  id: number;
}

/** An artist listing row, which always carries its tag ids. */
type ArtistRow = ApiGalleryListItem & { tag_ids: number[] };

// ---- API parsing --------------------------------------------------------------
// nHentai responses are external data: each field is kept only when it has the
// documented type, so a changed or broken response cannot pass as a valid one.

const isNumberList = (value: unknown): value is number[] =>
  Array.isArray(value) && value.every((item) => typeof item === "number");
const isMediaId = (value: unknown): value is string | number =>
  typeof value === "string" || typeof value === "number";

function parseTag(value: unknown): ApiTag | null {
  if (!hasFields(value, { type: "string", name: "string" })) return null;
  const id = readField(value, "id");
  const slug = readField(value, "slug");
  const url = readField(value, "url");
  const count = readField(value, "count");
  return {
    type: value.type,
    name: value.name,
    ...(typeof id === "number" ? { id } : {}),
    ...(typeof slug === "string" ? { slug } : {}),
    ...(typeof url === "string" ? { url } : {}),
    ...(typeof count === "number" ? { count } : {}),
  };
}

/** A list of tags, without entries that are not tags; null when it is not a list. */
function parseTagList(value: unknown): ApiTag[] | null {
  if (!Array.isArray(value)) return null;
  return (value as unknown[])
    .map(parseTag)
    .filter((tag): tag is ApiTag => tag !== null);
}

/** A tag search answer; exhaustive when nHentai listed fewer entries than `limit`. */
function parseTagSearch(value: unknown, limit: number): TagSearchAnswer | null {
  const tags = parseTagList(value);
  return tags && Array.isArray(value)
    ? { tags, exhaustive: value.length < limit }
    : null;
}

function parseListItem(value: unknown): ApiGalleryListItem | null {
  if (!isRecord(value) || typeof value.id !== "number") return null;
  const {
    media_id: mediaId,
    english_title: englishTitle,
    japanese_title: japaneseTitle,
    thumbnail,
    num_pages: numPages,
    tag_ids: tagIds,
  } = value;
  return {
    id: value.id,
    ...(isMediaId(mediaId) ? { media_id: mediaId } : {}),
    ...(isNullableString(englishTitle) ? { english_title: englishTitle } : {}),
    ...(isNullableString(japaneseTitle)
      ? { japanese_title: japaneseTitle }
      : {}),
    ...(isNullableString(thumbnail) ? { thumbnail } : {}),
    ...(typeof numPages === "number" ? { num_pages: numPages } : {}),
    ...(isNumberList(tagIds) ? { tag_ids: tagIds } : {}),
  };
}

/** A search or listing page; null unless it has a result list and a whole page count. */
function parseSearchResponse(value: unknown): ApiSearchResponse | null {
  if (!isRecord(value) || !Array.isArray(value.result)) return null;
  const { num_pages: numPages, per_page: perPage, total } = value;
  if (!isNonNegativeInteger(numPages)) return null;
  const rows = (value.result as unknown[]).map(parseListItem);
  const result = rows.filter((row): row is ApiGalleryListItem => row !== null);
  return {
    result,
    num_pages: numPages,
    ...(typeof perPage === "number" ? { per_page: perPage } : {}),
    ...(typeof total === "number" ? { total } : {}),
    rejectedRows: rows.length - result.length,
  };
}

function parseImageRef(value: unknown): { path?: string } | string | null {
  if (value === null || typeof value === "string") return value;
  const path = readField(value, "path");
  return typeof path === "string" ? { path } : {};
}

/**
 * One page entry. An entry without a path still counts toward the page total:
 * its URL is then built from the media id, as for galleries with no page list.
 */
function parsePage(value: unknown): ApiPage | null {
  if (!isRecord(value)) return null;
  const { number, path, thumbnail, width, height } = value;
  return {
    // Page numbers are 1-based, so 0 never matches a page and falls back too.
    number: typeof number === "number" ? number : 0,
    path: typeof path === "string" ? path : "",
    ...(typeof thumbnail === "string" ? { thumbnail } : {}),
    ...(isPositiveId(width) && isPositiveId(height) ? { width, height } : {}),
  };
}

/** A gallery's detail, keeping only the fields that have their documented types. */
function parseGalleryDetail(value: unknown): ApiGalleryDetail | null {
  if (!isRecord(value)) return null;
  const {
    media_id: mediaId,
    title,
    cover,
    thumbnail,
    scanlator,
    num_pages: numPages,
    tags,
    pages,
    upload_date: uploadDate,
  } = value;
  const english = readField(title, "english");
  const japanese = readField(title, "japanese");
  const pretty = readField(title, "pretty");
  const parsedTags = parseTagList(tags);
  const pageList = Array.isArray(pages)
    ? (pages as unknown[]).map(parsePage)
    : undefined;
  // A page entry that is not an object would leave a hole in the page count.
  if (pageList?.includes(null)) return null;
  return {
    ...(isMediaId(mediaId) ? { media_id: mediaId } : {}),
    ...(isRecord(title)
      ? {
          title: {
            ...(isNullableString(english) ? { english } : {}),
            ...(isNullableString(japanese) ? { japanese } : {}),
            ...(isNullableString(pretty) ? { pretty } : {}),
          },
        }
      : {}),
    ...(cover !== undefined ? { cover: parseImageRef(cover) } : {}),
    ...(thumbnail !== undefined ? { thumbnail: parseImageRef(thumbnail) } : {}),
    ...(isNullableString(scanlator) ? { scanlator } : {}),
    ...(typeof numPages === "number" ? { num_pages: numPages } : {}),
    ...(parsedTags ? { tags: parsedTags } : {}),
    ...(pageList
      ? {
          pages: pageList.filter((page): page is ApiPage => page !== null),
        }
      : {}),
    ...(typeof uploadDate === "number" ? { upload_date: uploadDate } : {}),
  };
}

/** A gallery's detail, or null with the HTTP status when it can't be had. */
async function fetchGalleryDetail(
  id: string,
  signal?: AbortSignal,
  maxRetries?: number
): Promise<{ status: number; detail: ApiGalleryDetail | null }> {
  const { status, data } = await throttledFetchJson(
    "gallery",
    `${BASE}/api/v2/galleries/${id}`,
    { headers: headers(), ...(signal ? { signal } : {}) },
    undefined,
    maxRetries
  );
  const detail = status === 200 ? parseGalleryDetail(data) : null;
  if (detail?.upload_date)
    boundedSet(
      uploadTimes,
      UPLOAD_TIMES_MAX,
      Number(id),
      detail.upload_date * 1000
    );
  return { status, detail };
}

// ---- upload date estimates ----------------------------------------------------
// Search rows carry no upload date, but gallery IDs are given out in upload
// order, so a date is read off between two galleries whose dates are known.

/** Upload times (ms) by gallery ID, from every gallery detail fetched. A
 *  gallery's date never changes, so they are kept for the process lifetime. */
const uploadTimes = new Map<number, number>();
const UPLOAD_TIMES_MAX = 5_000;

/** Whether a gallery in this ID range has a known upload time. */
function hasUploadTimeWithin(from: number, to: number): boolean {
  for (const id of uploadTimes.keys()) if (id >= from && id <= to) return true;
  return false;
}

/**
 * Upload times of a run of Newest results, read off between known galleries at
 * (or just outside) its two ends, which are looked up when missing: at most
 * two detail requests, and one when the page before gave the first end. The
 * rate of uploads varies, so a gallery further away than an eighth of the
 * run's own ID range does not count as its end. All or nothing: without both
 * ends, the dates that are known would pull the rest of the run to them.
 */
async function estimateUploadTimes(
  galleryIds: readonly string[],
  { signal, waitBudgetMs = Infinity }: DoujinDateEstimateOptions = {}
): Promise<Map<string, number>> {
  const estimates = new Map<string, number>();
  const ids = galleryIds.map(Number).filter(isPositiveId);
  if (!ids.length) return estimates;
  const newest = Math.max(...ids);
  const oldest = Math.min(...ids);
  const slack = (newest - oldest) / 8;
  const missing = new Set<number>();
  if (!hasUploadTimeWithin(newest, newest + slack)) missing.add(newest);
  if (!hasUploadTimeWithin(oldest - slack, oldest)) missing.add(oldest);
  const lookupMs =
    estimatedSlotWaitMs("gallery") +
    (missing.size - 1) * classIntervalMs("gallery") * throttleMultiplier;
  if (missing.size && lookupMs > waitBudgetMs) return estimates;
  for (const id of missing) {
    // Not worth a retry: that would only add to nHentai's rate limit.
    await fetchGalleryDetail(String(id), signal, 0);
    if (!uploadTimes.has(id)) return estimates;
  }

  const known = [...uploadTimes].toSorted(([a], [b]) => a - b);
  for (const id of ids) {
    const next = known.findIndex(([knownId]) => knownId >= id);
    const [aboveId, aboveTime] = known[next];
    const [belowId, belowTime] = aboveId === id ? known[next] : known[next - 1];
    const share =
      aboveId === belowId ? 0 : (id - belowId) / (aboveId - belowId);
    estimates.set(
      String(id),
      Math.round(belowTime + share * (aboveTime - belowTime))
    );
  }
  return estimates;
}

const SEARCH_PAGE_SIZE = 25;

function directGalleryId(query: string): string | null {
  return (
    nhentaiDescriptor.parseGalleryReference(query, { bareId: true })
      ?.galleryId ?? null
  );
}

/**
 * The ordering nhentai.net is asked for: an advertised popularity sort as is,
 * anything else as its newest-first `date` order.
 */
export function nhentaiSearchOrder(sort?: DoujinSort): string {
  return sort && sort !== "default" && offeredSort("nhentai", sort) === sort
    ? sort
    : "date";
}

async function fetchSearchPage(
  query: string,
  page: number,
  sort?: DoujinSort,
  signal?: AbortSignal
): Promise<ApiSearchResponse> {
  const params = new URLSearchParams({ query, page: String(page) });
  const order = nhentaiSearchOrder(sort);
  // Search defaults to newest; only a popularity order is sent.
  if (order !== "date") params.set("sort", order);
  const res = await throttledFetchJson(
    "search",
    `${BASE}/api/v2/search?${params.toString()}`,
    { headers: headers(), ...(signal ? { signal } : {}) }
  );
  if (res.status === 429)
    throw new Error(
      "nHentai is rate-limiting this search. Set a valid nHentai API key in Settings → Sources to raise the limit, then try again."
    );
  const response = res.status === 200 ? parseSearchResponse(res.data) : null;
  if (!response) throw new Error(`nHentai search failed (HTTP ${res.status})`);
  // Paging works on offsets into each page, so a dropped row would shift them.
  if (response.rejectedRows)
    throw new Error(
      "nHentai search returned invalid result rows. Please retry."
    );
  return response;
}

const slugTags = new Map<string, KnownTag>();
const slugTagInflight = new Map<string, Inflight<KnownTag | null>>();
/** A tag by its slug; null when nHentai has none. Lookups at the same time share one request. */
async function tagBySlug(
  type: string,
  slug: string,
  signal?: AbortSignal
): Promise<KnownTag | null> {
  const key = `${type}/${slug}`;
  const cached = slugTags.get(key);
  if (cached) return cached;
  signal?.throwIfAborted();
  let entry = slugTagInflight.get(key);
  if (!entry || entry.ac.signal.aborted) {
    const ac = new AbortController();
    const started: Inflight<KnownTag | null> = {
      promise: fetchTagBySlug(type, slug, ac.signal).finally(() => {
        if (slugTagInflight.get(key) === started) slugTagInflight.delete(key);
      }),
      ac,
      waiters: 0,
    };
    slugTagInflight.set(key, started);
    entry = started;
  }
  return awaitInflight(entry, signal);
}

async function fetchTagBySlug(
  type: string,
  slug: string,
  signal: AbortSignal
): Promise<KnownTag | null> {
  const key = `${type}/${slug}`;
  const res = await throttledFetchJson(
    "tags",
    `${BASE}/api/v2/tags/${type}/${encodeURIComponent(slug)}`,
    { headers: headers(), signal }
  );
  if (res.status === 404) return null;
  const tag = res.status === 200 ? parseTag(res.data) : null;
  const id = tag?.id;
  if (
    !tag ||
    id === undefined ||
    !isPositiveId(id) ||
    mapTagType(tag.type) !== type ||
    tag.slug !== slug
  ) {
    throw new Error(`nHentai ${type} lookup failed (HTTP ${res.status})`);
  }
  const known: KnownTag = { ...tag, id };
  boundedSet(slugTags, 2048, key, known);
  rememberTag(id, known);
  return known;
}

// Artist pages have no language/exclusion parameters. Cache their native rows
// briefly, then filter before slicing so page offsets and totals stay exact.
// Pages are fetched lazily: a capped search() and a searchPage() without
// exactTotal stop as soon as they have enough rows; only a searchPage() that
// asks for an exact total reads to the end.
interface ArtistListing {
  until: number;
  rows: ArtistRow[];
  seen: Set<number>;
  nextPage: number;
  done: boolean;
  loading: Promise<void> | null;
}
const artistListings = new Map<string, ArtistListing>();

async function fetchArtistListingPage(
  entry: ArtistListing,
  artist: KnownTag,
  order: string
): Promise<void> {
  const page = entry.nextPage;
  const params = new URLSearchParams({
    tag_id: String(artist.id),
    sort: order,
    page: String(page),
    per_page: String(LISTING_PAGE_SIZE),
  });
  const res = await throttledFetchJson(
    "listing",
    `${BASE}/api/v2/galleries/tagged?${params.toString()}`,
    { headers: headers() }
  );
  const listing = res.status === 200 ? parseSearchResponse(res.data) : null;
  if (!listing) {
    throw new Error(`nHentai artist listing failed (HTTP ${res.status})`);
  }
  if (listing.rejectedRows)
    throw new Error("nHentai artist listing contained invalid metadata.");
  const fresh: ArtistRow[] = [];
  for (const row of listing.result) {
    const tagIds = row.tag_ids;
    if (!Number.isSafeInteger(row.id) || !tagIds)
      throw new Error("nHentai artist listing contained invalid metadata.");
    if (tagIds.includes(artist.id) && !entry.seen.has(row.id)) {
      fresh.push({ ...row, tag_ids: tagIds });
      entry.seen.add(row.id);
    }
  }
  // An artist whose galleries are partly hidden is listed with pages for all of
  // them, and those after the last visible gallery are empty: a page that isn't
  // full ends the listing too (checked 2026-12-24 against search totals).
  const done =
    page >= listing.num_pages ||
    (listing.per_page !== undefined &&
      listing.result.length < listing.per_page);
  if (!done && !listing.result.length)
    throw new Error("nHentai artist listing was incomplete. Please retry.");
  // Commit only after the whole page validated, so a failure never leaves a
  // half-applied page behind.
  entry.rows.push(...fresh);
  entry.nextPage = page + 1;
  entry.done = done;
}

/** The artist's native rows, read until `enough(rows)` holds or the listing ends. */
async function artistRows(
  artist: KnownTag,
  sort?: DoujinSort,
  enough?: (rows: readonly ApiGalleryListItem[]) => boolean,
  signal?: AbortSignal
): Promise<{ rows: ArtistRow[]; done: boolean }> {
  const order = nhentaiSearchOrder(sort);
  const key = JSON.stringify([artist.id, order, getApiKey()]);
  let entry = artistListings.get(key);
  if (!entry || entry.until <= Date.now()) {
    entry = {
      until: Date.now() + 60_000,
      rows: [],
      seen: new Set(),
      nextPage: 1,
      done: false,
      loading: null,
    };
    artistListings.set(key, entry);
    while (artistListings.size > 8) deleteOldest(artistListings);
  }
  const current = entry;
  try {
    // oxlint-disable-next-line eslint/no-unmodified-loop-condition -- enough() re-reads current.rows, which each page fetch grows
    while (!current.done && !enough?.(current.rows)) {
      signal?.throwIfAborted();
      current.loading ??= fetchArtistListingPage(
        current,
        artist,
        order
      ).finally(() => {
        current.loading = null;
      });
      await raceAbort(current.loading, signal);
    }
  } catch (error) {
    if (!signal?.aborted && artistListings.get(key) === current)
      artistListings.delete(key);
    throw error;
  }
  return { rows: current.rows, done: current.done };
}

interface BannedExclusion {
  ns?: string;
  name: string;
  /** Bare bans only: the ban as a whole word or phrase in a title. */
  title?: RegExp;
}

function normalizeTagName(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

/**
 * Banned tags as artist-listing filters. A namespaced ban matches a tag of
 * exactly that name in that namespace; a bare ban matches a tag of exactly
 * that name in any namespace, or a whole word or phrase in a title.
 */
function parseBannedExclusions(): BannedExclusion[] {
  const exclusions = buildBannedExclusions().match(/-([a-z]+:)?"[^"]*"/g) ?? [];
  const out: BannedExclusion[] = [];
  for (const exclusion of exclusions) {
    const match = /^-(?:([a-z]+):)?"([^"]*)"$/.exec(exclusion);
    if (!match) continue;
    const name = normalizeTagName(match[2]);
    if (!name) continue;
    if (match[1]) {
      out.push({ ns: match[1], name });
      continue;
    }
    const phrase = name
      .split(" ")
      .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
      .join("\\s+");
    out.push({
      name,
      title: new RegExp(`(?<![\\p{L}\\p{N}])${phrase}(?![\\p{L}\\p{N}])`, "iu"),
    });
  }
  return out;
}

/**
 * The artist's rows after language and ban filtering. With `need`, listing
 * pages are only fetched until at least that many rows survive the filters
 * (or the listing ends); without it, the whole catalog is read. Null when the
 * artist or language slug doesn't resolve, so the caller falls back to the
 * search engine.
 */
async function exactArtistRows(
  lookup: NonNullable<ReturnType<typeof nhentaiArtistSearch>>,
  sort?: DoujinSort,
  need = Infinity,
  signal?: AbortSignal
): Promise<{ rows: ApiGalleryListItem[]; done: boolean } | null> {
  const artist = await tagBySlug("artist", lookup.slug, signal);
  if (!artist) return null;
  const language =
    lookup.language === "all"
      ? null
      : await tagBySlug("language", lookup.language, signal);
  if (lookup.language !== "all" && !language) return null;
  const exclusions = parseBannedExclusions();
  let minRows = Number.isFinite(need) ? need : Infinity;
  let processed = 0;
  const kept: ApiGalleryListItem[] = [];
  for (;;) {
    const listing = await artistRows(
      artist,
      sort,
      Number.isFinite(minRows) ? (rows) => rows.length >= minRows : undefined,
      signal
    );
    const batch = listing.rows.slice(processed);
    processed = listing.rows.length;
    if (batch.length) {
      kept.push(
        ...(await filterArtistRows(batch, language, exclusions, signal))
      );
    }
    if (listing.done || kept.length >= need)
      return { rows: kept, done: listing.done };
    minRows = listing.rows.length + 1; // filters dropped rows: read one more page
  }
}

/** Rows asked for with one page of an artist's listing. */
const LISTING_PAGE_SIZE = 100;
/** The longest listing read in place of one search: two pages take about as long as it would have to wait. */
const LISTING_IN_PLACE_OF_SEARCH = 2 * LISTING_PAGE_SIZE;
const UNCENSORED_WORD = /(?<![\p{L}\p{N}])uncensored(?![\p{L}\p{N}])/iu;

/**
 * Whether an artist's listing can be had sooner than a search. nHentai limits
 * the two apart, so a run of artist queries is done sooner over both.
 */
const listingIsSooner = () =>
  estimatedSlotWaitMs("search") >
  Math.max(estimatedSlotWaitMs("suggest"), estimatedSlotWaitMs("listing"));

/**
 * What a search for an artist's galleries marked uncensored finds, read off
 * the artist's listing: rows with the tag, or the word in a title. Null when
 * the listing doesn't settle it, so the search has to be sent: the artist
 * isn't found by that name or has too many galleries, or a request failed.
 */
async function uncensoredArtistRows(
  { artist, language }: { artist: string; language: string },
  signal?: AbortSignal
): Promise<ApiGalleryListItem[] | null> {
  try {
    const name = normalizeTagName(artist);
    const found = (
      await searchTagsCached({ query: name, type: "artist", limit: 10 }, signal)
    )?.find(
      (tag) => tag.type === "artist" && normalizeTagName(tag.name) === name
    );
    if (
      !found ||
      !isPositiveId(found.id) ||
      (found.count ?? Infinity) > LISTING_IN_PLACE_OF_SEARCH
    )
      return null;
    const [languageTag, uncensored] = await Promise.all([
      tagBySlug("language", language.toLowerCase(), signal),
      tagBySlug("tag", "uncensored", signal),
    ]);
    if (!languageTag || !uncensored) return null;
    const { rows, done } = await artistRows(
      { ...found, id: found.id },
      undefined,
      (read) => read.length >= LISTING_IN_PLACE_OF_SEARCH,
      signal
    );
    if (!done) return null;
    return await filterArtistRows(
      rows.filter(
        (row) =>
          row.tag_ids.includes(uncensored.id) ||
          [row.english_title, row.japanese_title].some(
            (title) => !!title && UNCENSORED_WORD.test(title)
          )
      ),
      languageTag,
      parseBannedExclusions(),
      signal
    );
  } catch {
    signal?.throwIfAborted();
    return null;
  }
}

async function filterArtistRows(
  all: readonly ArtistRow[],
  language: KnownTag | null,
  exclusions: readonly BannedExclusion[],
  signal?: AbortSignal
): Promise<ArtistRow[]> {
  let rows = language
    ? all.filter((row) => row.tag_ids.includes(language.id))
    : [...all];
  if (exclusions.length && rows.length) {
    const tags = await resolveTags(
      rows.flatMap((row) => row.tag_ids),
      signal
    );
    if (rows.some((row) => row.tag_ids.some((id) => !tags.has(id))))
      throw new Error(
        "nHentai tag metadata could not be loaded to apply banned tags. Please retry."
      );
    rows = rows.filter(
      (row) =>
        !exclusions.some(
          (exclusion) =>
            [row.english_title, row.japanese_title].some(
              (title) => !!title && !!exclusion.title?.test(title)
            ) ||
            row.tag_ids.some((id) => {
              const tag = tags.get(id);
              return (
                !!tag &&
                (!exclusion.ns || mapTagType(tag.type) === exclusion.ns) &&
                normalizeTagName(tag.name) === exclusion.name
              );
            })
        )
    );
  }
  return rows;
}

/**
 * Search rows only carry `thumbnail` (galleries/{media}/thumb.{ext}, about
 * 500px wide). Every gallery also serves the detail endpoint's dedicated
 * cover beside it (cover.{ext}, about 700px wide) under the same extension,
 * so cards use that instead of a blurry upscaled thumbnail.
 */
function searchCoverPath(thumbnail: string): string {
  return thumbnail.replace(/(^|\/)thumb(\.[^/]+)$/, "$1cover$2");
}

/** Listing rows returned before their tags were known, for `searchDetails`. */
const deferredRows = new Map<string, ApiGalleryListItem>();
const DEFERRED_ROWS_MAX = 1000;

async function mapSearchRows(
  items: ApiGalleryListItem[],
  signal?: AbortSignal,
  opts: Pick<DoujinSearchPageOptions, "requireMetadata" | "deferMetadata"> = {}
): Promise<NhentaiSearchRow[]> {
  if (!items.length) return [];
  const tagIds = items.flatMap((item) =>
    Array.isArray(item?.tag_ids) ? item.tag_ids : []
  );
  const [cdn, tagsById] = await Promise.all([
    raceAbort(getCdn(), signal),
    opts.deferMetadata
      ? tagCache
      : resolveTags(tagIds, signal, opts.requireMetadata),
  ]);
  return items
    .filter((item) => item && typeof item.id === "number")
    .map((item) => {
      const id = String(item.id);
      const title =
        item.english_title || item.japanese_title || `Gallery ${id}`;
      const resolved = (item.tag_ids ?? [])
        .map((tagId) => tagsById.get(tagId))
        .filter((tag): tag is ApiTag => !!tag);
      const detailsPending =
        opts.deferMetadata === true &&
        (item.tag_ids ?? []).some((tagId) => !tagsById.has(tagId));
      if (detailsPending) boundedSet(deferredRows, DEFERRED_ROWS_MAX, id, item);
      // Some of the artists would read as all of them, so a pending row gives
      // only its language.
      const split = splitTags(detailsPending ? [] : resolved);
      const { langTags } = splitTags(resolved);
      return {
        ...(detailsPending ? { detailsPending } : {}),
        source: "nhentai",
        galleryId: id,
        title,
        titleAlt: item.japanese_title || undefined,
        coverUrl: item.thumbnail
          ? joinServer(cdn.thumbServers[0], searchCoverPath(item.thumbnail))
          : undefined,
        tags: split.tags,
        tagNamespaces: split.tagNamespaces,
        artists: split.artists,
        series: split.parodies[0],
        parodies: split.parodies,
        groups: split.groups,
        characters: split.characters,
        language: detectLanguage(langTags, title),
        pageCount: item.num_pages ?? undefined,
        url: `${BASE}/g/${id}/`,
      };
    });
}

/**
 * Keeps background checks from asking for more once nHentai refused them
 * something. Nothing else goes by it: what the user opens or downloads is
 * asked for as always.
 */
function checkPause(reason: string) {
  let refusedAt = -Infinity;
  return {
    /** Throws while the last refusal is recent. */
    check(): void {
      if (Date.now() - refusedAt < nhentaiRateLimits.imagePauseMs)
        throw new ImagesRefusedError(reason);
    },
    start(): void {
      refusedAt = Date.now();
    },
  };
}

const DETAILS_REFUSED = "nHentai is limiting gallery requests.";
const detailPause = checkPause(DETAILS_REFUSED);
/**
 * One background check asks for a gallery's details at a time: those requests
 * share a queue with the galleries the user opens and downloads, seconds apart.
 */
const detailCheckSlot = createSlots(1);

/**
 * A gallery's details for a background check: one request, and none for a while
 * after nHentai refused one to a page check. Whoever checks tries again itself.
 */
async function checkGalleryDetail(
  galleryId: string,
  signal?: AbortSignal,
  onRefused?: () => void
): Promise<ApiGalleryDetail> {
  const { status, detail } = await detailCheckSlot(async () => {
    signal?.throwIfAborted();
    detailPause.check();
    const answer = await fetchGalleryDetail(galleryId, signal, 0);
    if (answer.status === 429) {
      onRefused?.();
      throw new ImagesRefusedError(DETAILS_REFUSED);
    }
    return answer;
  });
  if (isGone(status))
    throw new ImagesGoneError(`nHentai has no gallery ${galleryId}.`);
  if (!detail) throw new Error(`nHentai gallery fetch failed (HTTP ${status})`);
  return detail;
}

/**
 * Every tag nHentai lists for a gallery; its artists, language and the like
 * can't state an edition. A refusal doesn't pause page checks: one of these is
 * sent now and then, and a search the user started goes by its own.
 */
async function getGalleryTags(
  galleryId: string,
  signal?: AbortSignal
): Promise<string[]> {
  const { tags } = await checkGalleryDetail(galleryId, signal);
  if (!tags) throw new Error(`nHentai listed no tags for ${galleryId}.`);
  return tags
    .filter((tag) => mapTagType(tag.type) === "tag")
    .map((tag) => tag.name);
}

/**
 * A gallery's page thumbnails, by position. nHentai bans clients that ask for
 * addresses it doesn't list, so none is ever made up: a gallery that doesn't
 * list one for each of its pages has none.
 */
async function getSmallPages(
  galleryId: string,
  signal?: AbortSignal
): Promise<SmallPage[]> {
  const detail = await checkGalleryDetail(galleryId, signal, () =>
    detailPause.start()
  );
  const listed = (detail.pages ?? []).toSorted((a, b) => a.number - b.number);
  const count = detail.num_pages || listed.length;
  const { thumbServers } = await raceAbort(getCdn(), signal);
  if (!thumbServers.length)
    throw new Error("nHentai named no thumbnail server.");
  const pages = listed.flatMap(
    ({ number, thumbnail, width, height }, position) => {
      const url = thumbnail && joinServer(thumbServers[0], thumbnail);
      if (!url || number !== position + 1) return [];
      const pageSize = pageSizeOf(width, height);
      return [{ url, ...(pageSize ? { pageSize } : {}) }];
    }
  );
  if (!count || pages.length !== count)
    throw new ImagesGoneError(
      `nHentai did not list the page thumbnails of gallery ${galleryId}.`
    );
  return pages;
}

const imagePause = checkPause("nHentai is limiting image requests.");

/**
 * Keeps the images a Better Edition Search compares within what nHentai allows.
 * The covers and previews a page shows don't wait here: those are the bursts of
 * normal browsing its limit makes room for.
 */
const imageLimit: ImageLimit = {
  async turn(signal) {
    imagePause.check();
    await acquireSlot("image", signal);
    // Refused while this one waited.
    imagePause.check();
  },
  refused: () => imagePause.start(),
};

export const nhentaiProvider: DoujinProvider = {
  ...descriptorIdentity(nhentaiDescriptor),
  meta: { paging: "offset" },
  getSmallPages,
  getGalleryTags,
  imageLimit,

  async search(
    query: string,
    limit = 24,
    sort?: DoujinSort
  ): Promise<DoujinSearchResult[]> {
    const q = query.trim();
    if (!q) return [];

    // A bare gallery id / URL should resolve to that single gallery. The full
    // DoujinGallery doubles as a search row (it extends DoujinSearchResult).
    const id = directGalleryId(q);
    if (id) return [await this.getGallery(id)];
    // An artist or language slug that doesn't resolve falls through to the
    // search engine.
    const artist = nhentaiArtistSearch(q);
    const cap = Math.min(Math.max(1, limit), 250);
    const artistListing = artist
      ? await exactArtistRows(artist, sort, cap)
      : null;
    if (artistListing) return mapSearchRows(artistListing.rows.slice(0, cap));

    // Append configured banned-tag exclusions so galleries carrying any of them
    // never show up in keyword/tag searches. (A bare gallery-ID lookup above is
    // an explicit request and intentionally skips this filter.)
    const searchQuery = nhentaiSearchQuery(q, buildBannedExclusions());
    if (!searchQuery) return [];
    const want = Math.max(limit, 1);
    // The API serves a fixed page size (`per_page`, 25 live-observed; there is
    // no `limit` parameter) and paginates via `page`. Walk the pages until
    // we've collected `want` results or run out of pages. A hard cap keeps
    // open-ended queries (e.g. a single common tag) from issuing dozens of
    // sequential page requests — which is slow and easily trips nHentai's rate
    // limits, especially without a valid API key.
    const MAX_RESULTS = 250;
    const target = Math.min(want, MAX_RESULTS);
    const out: NhentaiSearchRow[] = [];
    const seen = new Set<string>();

    const maxPages = Math.ceil(MAX_RESULTS / SEARCH_PAGE_SIZE);
    let page = 1;
    while (page <= maxPages) {
      // throttledFetchJson spaces pages through the shared throttle and retries
      // transient 429/5xx with capped exponential backoff, so a multi-page
      // search doesn't fail on a single throttled request.
      const res = await fetchSearchPage(searchQuery, page, sort);
      const items = res.result;
      if (!items.length) break;

      for (const item of await mapSearchRows(items)) {
        if (seen.has(item.galleryId)) continue;
        seen.add(item.galleryId);
        out.push(item);
        if (out.length >= target) return out;
      }

      const totalPages = res.num_pages ?? 0;
      page++;
      if (page > totalPages) break;
      // Page spacing is enforced by the shared throttle — no extra pause needed.
    }

    return out.slice(0, want);
  },

  async searchPage(
    query: string,
    offset: number,
    limit: number,
    sort?: DoujinSort,
    opts?: DoujinSearchPageOptions
  ) {
    const q = query.trim();
    if (!q) return { items: [], total: 0 };
    const signal = opts?.signal;
    const id = directGalleryId(q);
    if (id) {
      const gallery = await this.getGallery(id);
      return { items: offset ? [] : [gallery], total: 1 };
    }
    const artist = nhentaiArtistSearch(q);
    const artistListing = artist
      ? await exactArtistRows(
          artist,
          sort,
          opts?.exactTotal === false ? offset + limit : Infinity,
          signal
        )
      : null;
    if (artistListing) {
      const { rows, done } = artistListing;
      const slice = rows.slice(offset, offset + limit);
      const total = !done
        ? Math.max(rows.length, offset + slice.length + 1)
        : rows.length;
      return {
        items: await mapSearchRows(slice, signal, opts),
        total,
      };
    }
    const uncensored =
      nhentaiSearchOrder(sort) === "date" && listingIsSooner()
        ? nhentaiUncensoredArtistSearch(q)
        : null;
    const listed =
      uncensored && (await uncensoredArtistRows(uncensored, signal));
    if (listed)
      return {
        items: await mapSearchRows(
          listed.slice(offset, offset + limit),
          signal,
          opts
        ),
        total: listed.length,
      };
    const searchQuery = nhentaiSearchQuery(q, buildBannedExclusions());
    if (!searchQuery) return { items: [], total: 0 };
    const fetched = new Map<number, ApiSearchResponse>();
    const getPage = async (page: number) => {
      const cached = fetched.get(page);
      if (cached) return cached;
      const loaded = await fetchSearchPage(searchQuery, page, sort, signal);
      fetched.set(page, loaded);
      return loaded;
    };
    let page = Math.floor(offset / SEARCH_PAGE_SIZE) + 1;
    let response = await getPage(page);
    const reportedPerPage = response.per_page;
    const perPage =
      reportedPerPage !== undefined &&
      Number.isSafeInteger(reportedPerPage) &&
      reportedPerPage > 0
        ? reportedPerPage
        : SEARCH_PAGE_SIZE;
    const correctPage = Math.floor(offset / perPage) + 1;
    if (correctPage !== page) {
      page = correctPage;
      response = await getPage(page);
    }
    const numPages = response.num_pages;
    const reportedTotal = response.total;
    let total: number;
    // The public schema permits a null total; skip fetching the last page when
    // exact totals aren't requested unless we're already reading it.
    if (
      reportedTotal !== undefined &&
      Number.isSafeInteger(reportedTotal) &&
      reportedTotal >= 0
    ) {
      total = reportedTotal;
    } else if (opts?.exactTotal === false && page < numPages) {
      total = numPages * perPage;
    } else {
      total = numPages
        ? (numPages - 1) * perPage + (await getPage(numPages)).result.length
        : 0;
    }
    const rows = response.result.slice(
      offset % perPage,
      (offset % perPage) + limit
    );
    if (offset < total && !rows.length)
      throw new Error(
        "Could not load this nHentai results page. Please retry."
      );
    while (
      rows.length < limit &&
      page < numPages &&
      offset + rows.length < total
    ) {
      page++;
      const next = (await getPage(page)).result;
      if (!next.length) break;
      rows.push(...next.slice(0, limit - rows.length));
    }
    return {
      items: await mapSearchRows(rows, signal, opts),
      total,
    };
  },

  async searchDetails(galleryIds, signal) {
    return mapSearchRows(
      galleryIds.flatMap((id) => deferredRows.get(id) ?? []),
      signal
    );
  },

  estimateUploadTimes,

  /**
   * Tag/artist autocomplete, mirroring the live site's search dropdown.
   * Backed by `POST /api/v2/tags/search` (name-prefix search across all tag
   * types). Results are returned most-popular-first with their gallery count.
   */
  async suggest(
    query: string,
    limit = 10,
    _context?: string,
    signal?: AbortSignal,
    options?: DoujinSuggestOptions
  ): Promise<DoujinSuggestion[]> {
    const lookup = nhentaiAutocompleteQuery(query);
    if (!lookup) return [];
    const data = await searchTagsCached(
      { ...lookup, limit: Math.min(Math.max(limit, 1), 50) },
      signal,
      options?.waitBudgetMs
    );
    if (!data) return [];

    const out: DoujinSuggestion[] = [];
    for (const t of data) {
      if (!t?.name) continue;
      // Quote the name in the filter so names with spaces/specials survive.
      const filter = `${mapTagType(t.type)}:"${t.name}"`;
      out.push({
        source: "nhentai",
        type: mapTagType(t.type),
        name: t.name,
        count: typeof t.count === "number" ? t.count : undefined,
        filter,
        url: t.url ? `${BASE}${t.url}` : undefined,
      });
    }
    return out;
  },

  async getGallery(idOrUrl: string): Promise<DoujinGallery> {
    const id = directGalleryId(idOrUrl);
    if (!id)
      throw new Error("Could not parse an nHentai gallery ID from the input.");

    const { status, detail: g } = await fetchGalleryDetail(id);
    if (!g) {
      throw new Error(`nHentai gallery fetch failed (HTTP ${status})`);
    }

    const title =
      g.title?.pretty ||
      g.title?.english ||
      g.title?.japanese ||
      `Gallery ${id}`;
    // Original-language (Japanese) title for metadata sync; display title stays
    // in `title`.
    const titleAlt =
      g.title?.japanese ||
      (g.title?.english && g.title.english !== g.title?.pretty
        ? g.title.english
        : undefined) ||
      undefined;

    // Pages: prefer the explicit pages[] list, else synthesize from num_pages.
    const cdn = await getCdn();
    const imageServers = cdn.imageServers;
    const thumbServer = cdn.thumbServers[0];
    const mediaId = g.media_id != null ? String(g.media_id) : "";

    const apiPages: ApiPage[] =
      Array.isArray(g.pages) && g.pages.length ? g.pages : [];
    // Index the page list once: both the URL build below and resolvePageUrl
    // look pages up by number, and a per-page find() is O(n²) across a gallery.
    // First entry wins so duplicate `number` fields keep the old find() match.
    const pageByNumber = new Map<number, ApiPage>();
    for (const ap of apiPages) {
      if (!pageByNumber.has(ap.number)) pageByNumber.set(ap.number, ap);
    }
    const pageCount = apiPages.length || g.num_pages || 0;
    if (!pageCount)
      throw new Error(
        `Could not determine the page count for nHentai gallery ${id}.`
      );

    const pages: string[] = [];
    const pageFallbacks: (string | null)[] = [];
    for (let n = 1; n <= pageCount; n++) {
      const p = pageByNumber.get(n);
      let relPath = "";
      if (p?.path) {
        relPath = p.path;
      } else if (mediaId) {
        // Synthesize the canonical path: galleries/<mediaId>/<n>.<ext>
        const ext = apiPages[0]?.path?.split(".").pop() ?? "jpg";
        relPath = `galleries/${mediaId}/${n}.${ext}`;
      }
      if (!relPath)
        throw new Error(
          `Could not resolve image URLs for nHentai gallery ${id} (page ${n}).`
        );
      const primary = joinServer(imageServers[0], relPath);
      // The engine keeps a single static fallback per page, so order the
      // alternates same-quality first: the other full-res image servers, then
      // the low-res thumbnail as the last resort. resolvePageUrl below
      // re-resolves against the current CDN config at download time anyway.
      let fallback: string | null = null;
      for (let s = 1; s < imageServers.length; s++) {
        const alt = joinServer(imageServers[s], relPath);
        if (alt && alt !== primary) {
          fallback = alt;
          break;
        }
      }
      if (!fallback) {
        const thumbUrl = p?.thumbnail
          ? joinServer(thumbServer, p.thumbnail)
          : null;
        if (thumbUrl && thumbUrl !== primary) fallback = thumbUrl;
      }
      pages.push(primary);
      pageFallbacks.push(fallback);
    }

    // Tags: typed tags[] -> artists, characters, parodies, groups + flat list.
    const split = splitTags(g.tags ?? []);
    const language = detectLanguage(split.langTags, title);

    // Cover: prefer the dedicated cover, else the first thumbnail.
    const coverRel = typeof g.cover === "string" ? g.cover : g.cover?.path;
    const coverUrl = coverRel
      ? joinServer(thumbServer, coverRel)
      : (pageFallbacks[0] ?? undefined);

    return {
      source: "nhentai",
      galleryId: id,
      title,
      titleAlt,
      coverUrl,
      language,
      series: split.parodies[0],
      artists: split.artists,
      tags: split.tags,
      tagNamespaces: split.tagNamespaces,
      groups: split.groups,
      characters: split.characters,
      parodies: split.parodies,
      scanlator: g.scanlator?.trim() || undefined,
      pageCount,
      pages,
      pageFallbacks,
      uploadedAt: toIsoDate(g.upload_date),
      url: `${BASE}/g/${id}/`,
      // Rebuild a page's URLs against the *current* CDN config right before
      // fetching (and after a failure with forceRefresh), so long downloads
      // survive image-server rotation that would 404 stale pre-built URLs.
      resolvePageUrl: async (index, opts) => {
        if (index < 0 || index >= pageCount) return null;
        const cdnNow = await getCdn(opts?.forceRefresh === true);
        const p = pageByNumber.get(index + 1);
        let relPath = p?.path ?? "";
        if (!relPath && mediaId) {
          const ext = apiPages[0]?.path?.split(".").pop() ?? "jpg";
          relPath = `galleries/${mediaId}/${index + 1}.${ext}`;
        }
        if (!relPath) return null;
        const url2 = joinServer(cdnNow.imageServers[0], relPath);
        if (!url2) return null;
        const alts: string[] = [];
        for (let s = 1; s < cdnNow.imageServers.length; s++) {
          const alt = joinServer(cdnNow.imageServers[s], relPath);
          if (alt && alt !== url2 && !alts.includes(alt)) alts.push(alt);
        }
        const thumbUrl = p?.thumbnail
          ? joinServer(cdnNow.thumbServers[0], p.thumbnail)
          : null;
        if (!alts.length && thumbUrl && thumbUrl !== url2) alts.push(thumbUrl);
        return alts.length > 1
          ? { url: url2, fallback: alts[0], fallbacks: alts }
          : { url: url2, fallback: alts[0] ?? null };
      },
    };
  },
};
