/**
 * Unified search across Hitomi.la, nHentai, and the E-Hentai/ExHentai family.
 *
 * One query is parsed into a provider-agnostic form once, compiled to each
 * provider's real syntax, and fetched through bounded lanes that run
 * concurrently with explicit per-lane failure states. Results are
 * interleaved in deterministic source order (a streamed first page instead
 * appends each lane's share as it answers), grouped conservatively by exact
 * identity and matching works (see `sameWork`), and paged through a small
 * in-memory session store with opaque cursors.
 *
 * Cursor semantics: a cursor names the search state after the page that issued
 * it. The first request with a cursor produces the next page and pins that
 * page to the cursor; repeating the same cursor replays the same response.
 * Any cursor that is neither the pending one nor the last served one is stale.
 *
 * Details: a provider that needs another request for artists and tags (nHentai)
 * returns its cards first when the caller can take the details later. Such a
 * card can't be matched, so it stands alone until its details arrive; it
 * then joins the card it matches, if there is one (see `fillDetails`).
 *
 * Honesty constraints: provider relevance/recall legitimately differ; "N
 * unique galleries loaded" is never a summed provider total; uncertain
 * editions stay separate rather than being merged.
 */

import { randomBytes } from "node:crypto";
import { doujinProviders } from "../downloader/providers.js";
import type {
  DoujinSearchResult,
  ListContinuation,
} from "../downloader/types.js";
import { EhentaiUpstreamError } from "../downloader/ehentaiClient.js";
import { EHENTAI_LANGUAGES } from "../downloader/ehentai.js";
import {
  type CommonSearchQuery,
  DOUJIN_SOURCES,
  type DoujinSource,
  type GalleryVariant,
  type ProviderLaneStatus,
  type ProviderSearchStatus,
  type PublicDoujinSearchResult,
  type SearchCursor,
  type UnifiedSearchDetails,
  type UnifiedSearchEntry,
  type UnifiedSearchPage,
  type UnifiedSearchProgress,
} from "../contracts/doujin.js";
import {
  canWatchDoujinSource,
  offeredSort,
  parseGalleryReference,
  type UnifiedSort,
} from "../contracts/doujinProviders/index.js";
import { normalizeWatchQuery } from "../contracts/watchRules.js";
import { getAccountRevision, isAccountConfigured } from "./ehentaiAccount.js";
import { getDownloaderSettings } from "./settings.js";
import {
  compileEhentai,
  compileHitomi,
  compileNhentai,
  parseCommonQuery,
  type CompiledLaneQuery,
} from "./unifiedQuery.js";
import { type PhraseCheck, phraseMatcher } from "./unifiedPhrases.js";
import {
  compact,
  readWorkTitles,
  sameParts,
  type WorkTitles,
} from "./unifiedTitle.js";
import { awaitWithSignal } from "../lib/abort.js";
import { isOneOf } from "../contracts/guards.js";

// ---------------- limits ----------------

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 50;
/** A lane slower than this is reported unavailable (and retryable), so the
 *  page settles with the lanes that answered. */
const LANE_DEADLINE_MS = 12_000;
/**
 * Longest a lane that has its results waits for upload date estimates, within
 * the lane deadline: enough for nHentai's anonymous pacing to fit the CDN
 * lookup and both date lookups of a first search.
 */
const DATE_ESTIMATE_BUDGET_MS = 7_000;
/**
 * Hitomi's chunk size on a streamed first page: one hydration wave, so its
 * cards arrive fast. Later pages ask for the full page limit again.
 */
const STREAMED_FIRST_PAGE_HITOMI_LIMIT = 12;
/** Extra provider chunks per request beyond the first — bounds upstream work. */
const MAX_EXTRA_CHUNKS_PER_REQUEST = 2;
/** Word matches one chunk checks for a phrase before it gives the page a turn. */
const PHRASE_CHUNK_CANDIDATES = 100;
/** Word matches asked for at a time, so a chunk can stop at a full page. */
const PHRASE_BATCH = 25;
const SESSION_IDLE_TTL_MS = 15 * 60_000;
const MAX_SESSIONS = 50;
const MAX_ENTRIES_PER_SESSION = 2000;
const LANE_RETRY_LIMIT = 1;

/** The public fields of a provider's result; internal ones stay on the server. */
function toPublicSearchResult(r: DoujinSearchResult): PublicDoujinSearchResult {
  return {
    source: r.source,
    galleryId: r.galleryId,
    title: r.title,
    ...(r.titleAlt ? { titleAlt: r.titleAlt } : {}),
    ...(r.groups?.length ? { groups: r.groups } : {}),
    coverUrl: r.coverUrl || null,
    language: r.language || null,
    tags: r.tags,
    artists: r.artists,
    pageCount:
      r.pageCount !== undefined && r.pageCount >= 0 ? r.pageCount : null,
    url: r.url || null,
    uploadedAt: r.uploadedAt || null,
    ...(r.source === "ehentai" && r.site ? { site: r.site } : {}),
  };
}
// ---------------- typed errors ----------------

export class UnifiedQueryError extends Error {}
export class UnifiedSessionError extends Error {
  public readonly kind: "expired" | "invalidated" | "stale";

  constructor(message: string, kind: "expired" | "invalidated" | "stale") {
    super(message);
    this.name = "UnifiedSessionError";
    this.kind = kind;
  }
}

// ---------------- raw query classification: URLs/IDs are not keywords ----------------

type RawClassification =
  | { kind: "normal" }
  | { kind: "url"; source: DoujinSource; url: string }
  | { kind: "ambiguous-id" };

function classifyRawQuery(raw: string): RawClassification {
  const input = raw.trim();
  // Only gallery URLs are recognised here: without a chosen Doujin Provider a
  // bare number could belong to any of them.
  const ref = parseGalleryReference(input);
  if (ref) return { kind: "url", source: ref.source, url: ref.url ?? input };
  // A bare numeric id is ambiguous: every source uses numeric ids.
  if (/^\d{1,7}$/.test(input)) return { kind: "ambiguous-id" };
  return { kind: "normal" };
}

// ---------------- lanes ----------------

type LanePhase = "idle" | Exclude<ProviderLaneStatus, "searching">;

interface Candidate {
  pub: PublicDoujinSearchResult;
  /** 1-based rank within the provider's native result ordering. */
  rank: number;
  /** Upload time (ms) the Newest merge orders this card by: the source's own
   *  date, an estimate, or a neighbour's; null when its chunk has none. Never
   *  shown (see `pub.uploadedAt`). */
  date: number | null;
}

/** One bounded chunk of a lane's results. */
interface LaneChunk {
  items: DoujinSearchResult[];
  next: LaneState["continuation"];
}

interface LaneState {
  source: DoujinSource;
  phase: LanePhase;
  message?: string;
  retryable: boolean;
  /** Where the next chunk starts (hitomi/nhentai: an offset; ehentai: its
   *  list position); null before the first chunk and after the last. */
  continuation: number | ListContinuation | null;
  buffer: Candidate[];
  rank: number;
  /** The session's `mergedCards` count when the Newest merge last took from
   *  this lane (0 = never). Equal dates go to the lane that has waited
   *  longest, so sources take turns. */
  lastMergedAt: number;
  retriesUsed: number;
  /** Its last chunk ran out of time (or failed part-way) and returned what it
   *  had: the request being served does not ask it for another one. */
  cutShort: boolean;
}

interface SessionContext {
  query: string;
  /** The order every lane asks its Doujin Provider for. */
  sort: UnifiedSort;
  principal: string | null;
  accountRevision: number;
  /** Fingerprint of the downloader settings that affect results (bans). */
  settingsFingerprint: string;
}

interface UnifiedSession {
  context: SessionContext;
  compiled: Record<DoujinSource, CompiledLaneQuery>;
  lanes: LaneState[];
  /** identity key -> entryId */
  identityToEntry: Map<string, string>;
  /** entryId -> the works of the galleries on it that can be matched */
  entryWorks: Map<string, Work[]>;
  /** title key -> ids of the entries with a gallery of that title */
  titleToEntries: Map<string, Set<string>>;
  entries: Map<string, UnifiedSearchEntry>;
  pendingUpdates: Set<string>;
  seq: number;
  /** Cards the Newest merge has taken so far (see `lastMergedAt`). */
  mergedCards: number;
  /** Cursor whose response has not been produced yet (null when none). */
  nextCursor: SearchCursor | null;
  /** Cursor whose response was produced and is replayable (null on first page). */
  servedCursor: SearchCursor | null;
  lastResponse: UnifiedSearchPage | null;
  inflight: Promise<UnifiedSearchPage> | null;
  /** Where the request being served takes late details; null = nowhere, so
   *  its lanes wait for complete results. */
  details: { sink: UnifiedDetailsSink; signal: AbortSignal } | null;
  /** Every store key pointing at this session. */
  keys: Set<SearchCursor>;
  lastUsedAt: number;
}

const MAX_KEYS_PER_SESSION = 64;
const sessions = new Map<SearchCursor, UnifiedSession>();
const activeSessions = new Set<UnifiedSession>();

function issueCursor(): SearchCursor {
  return randomBytes(24).toString("base64url");
}

function evictExpired(): void {
  const t = Date.now();
  for (const session of activeSessions) {
    if (t - session.lastUsedAt <= SESSION_IDLE_TTL_MS) continue;
    for (const key of session.keys) sessions.delete(key);
    session.keys.clear();
    activeSessions.delete(session);
  }
  if (activeSessions.size <= MAX_SESSIONS) return;
  // Cap: drop least-recently-used sessions (their keys leave with them) until
  // back under the cap.
  const byAge = [...activeSessions].toSorted(
    (a, b) => a.lastUsedAt - b.lastUsedAt
  );
  for (const session of byAge) {
    if (activeSessions.size <= MAX_SESSIONS) break;
    for (const key of session.keys) sessions.delete(key);
    session.keys.clear();
    activeSessions.delete(session);
  }
}

function settingsFingerprint(): string {
  const s = getDownloaderSettings();
  return JSON.stringify([
    s.nhentaiBannedTags,
    s.hitomiBannedTags,
    s.ehentaiBannedTags,
  ]);
}

// ---------------- identity & matching works ----------------

function identityKey(source: DoujinSource, galleryId: string): string {
  // E-Hentai galleryId is already the canonical family `<gid>-<token>` shared
  // by both family hosts, so both representations coalesce here.
  return `${source}:${galleryId}`;
}

/** What decides whether two galleries are copies of one work (see `sameWork`). */
interface Work {
  titles: WorkTitles;
  /** Artists and circles: sources disagree on which one a name is. */
  credits: ReadonlySet<string>;
  language: string;
  pageCount: number;
}

/**
 * A gallery's work, or null when it can't be matched. Missing pieces are NOT
 * wildcards: without a title, credit, language or page count the gallery
 * keeps its own entry.
 */
function workOf(pub: PublicDoujinSearchResult): Work | null {
  const credited = [...pub.artists, ...(pub.groups ?? [])];
  const credits = new Set(credited.map(compact).filter(Boolean));
  const language = pub.language?.trim().toLowerCase();
  if (!credits.size || !language || !pub.pageCount) return null;
  const titles = readWorkTitles({
    title: pub.title,
    titleAlt: pub.titleAlt,
    credits: credited,
    language,
    tags: pub.tags,
  });
  if (!titles.keys.size) return null;
  return { titles, credits, language, pageCount: pub.pageCount };
}

/** Both sides name some, and none is the same. */
const conflict = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  a.size > 0 && b.size > 0 && a.isDisjointFrom(b);

/**
 * Two galleries are copies of one work in the same release: same core title
 * and censorship edition (one key), a shared credit, the same language, page
 * count and colour, and neither different translators nor different parts.
 */
function sameWork(a: Work, b: Work): boolean {
  return (
    a.language === b.language &&
    a.pageCount === b.pageCount &&
    a.titles.coloured === b.titles.coloured &&
    !a.titles.keys.isDisjointFrom(b.titles.keys) &&
    !a.credits.isDisjointFrom(b.credits) &&
    !conflict(a.titles.translators, b.titles.translators) &&
    sameParts(a.titles.parts, b.titles.parts)
  );
}

// ---------------- session lifecycle ----------------

function makeLane(source: DoujinSource): LaneState {
  return {
    source,
    phase: "idle",
    retryable: false,
    continuation: null,
    buffer: [],
    rank: 0,
    lastMergedAt: 0,
    retriesUsed: 0,
    cutShort: false,
  };
}

function newSession(
  query: string,
  sort: UnifiedSort,
  principal: string | null,
  compiled: Record<DoujinSource, CompiledLaneQuery>
): UnifiedSession {
  return {
    context: {
      query,
      sort,
      principal,
      accountRevision: getAccountRevision(),
      settingsFingerprint: settingsFingerprint(),
    },
    compiled,
    lanes: DOUJIN_SOURCES.map(makeLane),
    identityToEntry: new Map(),
    entryWorks: new Map(),
    titleToEntries: new Map(),
    entries: new Map(),
    pendingUpdates: new Set(),
    seq: 0,
    mergedCards: 0,
    nextCursor: null,
    servedCursor: null,
    lastResponse: null,
    inflight: null,
    details: null,
    keys: new Set(),
    lastUsedAt: Date.now(),
  };
}

/** Verify the session still matches the live account/settings/principal. */
function assertSessionLive(
  session: UnifiedSession,
  principal: string | null
): void {
  if (session.context.principal !== principal) {
    throw new UnifiedSessionError(
      "This search belongs to another session. Start again.",
      "invalidated"
    );
  }
  if (session.context.accountRevision !== getAccountRevision()) {
    throw new UnifiedSessionError(
      "The E-Hentai account changed; start the search again.",
      "invalidated"
    );
  }
  if (session.context.settingsFingerprint !== settingsFingerprint()) {
    throw new UnifiedSessionError(
      "Downloader settings changed; start the search again.",
      "invalidated"
    );
  }
}

function registerKey(session: UnifiedSession, cursor: SearchCursor): void {
  activeSessions.add(session);
  session.keys.delete(cursor);
  session.keys.add(cursor);
  sessions.set(cursor, session);
  while (session.keys.size > MAX_KEYS_PER_SESSION) {
    const oldest = session.keys.values().next().value;
    if (oldest === undefined) break;
    session.keys.delete(oldest);
    sessions.delete(oldest);
  }
}

// ---------------- lane fetching ----------------

function compileLanes(
  query: CommonSearchQuery
): Record<DoujinSource, CompiledLaneQuery> {
  return {
    hitomi: compileHitomi(query),
    nhentai: compileNhentai(query),
    ehentai: compileEhentai(query),
  };
}

function laneErrorInfo(error: unknown): {
  phase: LanePhase;
  message: string;
  retryable: boolean;
} {
  if (error instanceof EhentaiUpstreamError) {
    switch (error.kind) {
      case "rate-limited":
        return {
          phase: "rate-limited",
          message:
            "E-Hentai is rate-limiting searches. Try again in a few minutes.",
          retryable: true,
        };
      case "quota":
        return {
          phase: "rate-limited",
          message: "The E-Hentai quota is exhausted for this account.",
          retryable: false,
        };
      case "banned":
        // The adapter's own words, which give the ban's duration when known.
        return {
          phase: "rate-limited",
          message: error.message,
          retryable: false,
        };
      case "denied":
        return {
          phase: "failed",
          message:
            "The E-Hentai session was rejected. Re-test or re-save the account in Settings → Sources.",
          retryable: false,
        };
      case "unavailable":
      case "timeout":
        return {
          phase: "unavailable",
          message: "E-Hentai is unreachable right now.",
          retryable: true,
        };
      case "parse":
        return {
          phase: "failed",
          message: "E-Hentai returned an unexpected response.",
          retryable: true,
        };
      case "blocked":
      default:
        return {
          phase: "failed",
          message: "The E-Hentai search failed.",
          retryable: true,
        };
    }
  }
  if (
    error instanceof DOMException &&
    (error.name === "AbortError" || error.name === "TimeoutError")
  ) {
    return {
      phase: "unavailable",
      message: "The search timed out.",
      retryable: true,
    };
  }
  return {
    phase: "failed",
    message: "The provider search failed. You can retry this source.",
    retryable: true,
  };
}

async function runWithDeadline<T>(
  ms: number,
  signal: AbortSignal,
  fn: (laneSignal: AbortSignal) => Promise<T>
): Promise<T> {
  if (signal.aborted) throw new DOMException("aborted", "AbortError");
  const ac = new AbortController();
  const onAbort = () => ac.abort(new DOMException("aborted", "AbortError"));
  signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(
    () => ac.abort(new DOMException("lane deadline", "AbortError")),
    ms
  );
  timer.unref?.();
  try {
    return await awaitWithSignal(fn(ac.signal), ac.signal);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

const offsetOf = ({ continuation }: LaneState): number =>
  typeof continuation === "number" ? continuation : 0;

/** The lane's Doujin Provider answered, so its buffered cards can be placed. */
const hasAnswered = (lane: LaneState): boolean =>
  lane.phase === "success" || lane.phase === "exhausted";

/** Newest orders the page by upload date; every other sort takes turns. */
const isNewest = (session: UnifiedSession): boolean =>
  session.context.sort === "default";

/** Why a lane cannot reach its provider for this query (null = it can run).
 *  Unconfigured accounts and uncompilable queries never touch the network. */
function laneSkip(
  session: UnifiedSession,
  { source }: LaneState
): { phase: LanePhase; message: string } | null {
  const compiled = session.compiled[source];
  if (compiled.unsupported)
    return { phase: "unsupported-query", message: compiled.unsupported };
  if (source === "ehentai" && !isAccountConfigured()) {
    return {
      phase: "not-configured",
      message:
        "Save your E-Hentai/ExHentai account under Settings → Sources to search it here.",
    };
  }
  if (compiled.language && !EHENTAI_LANGUAGES.has(compiled.language)) {
    return {
      phase: "unsupported-query",
      message: `E-Hentai/ExHentai does not support the language “${compiled.language}”.`,
    };
  }
  // Skipped rather than silently searched in another order.
  const { sort } = session.context;
  return offeredSort(source, sort) === sort
    ? null
    : { phase: "not-applicable", message: "Sort not supported" };
}

/**
 * One chunk of an offset-paged lane that checks phrases itself: word matches
 * are read in batches and kept when they contain the phrases, until the page
 * is full or the chunk has checked its share. The continuation is the first
 * candidate not checked yet, so a chunk without matches is not the end of the
 * lane. Out of time (or failing part-way), it returns what it has. The
 * Doujin Provider's total counts word matches, so it is not passed on.
 */
async function fetchPhraseChunk(
  session: UnifiedSession,
  lane: LaneState,
  phrases: PhraseCheck,
  limit: number,
  signal: AbortSignal
): Promise<LaneChunk> {
  const provider = doujinProviders[lane.source];
  const matches = phraseMatcher(phrases);
  const start = offsetOf(lane);
  const end = start + PHRASE_CHUNK_CANDIDATES;
  const items: DoujinSearchResult[] = [];
  let next = start;
  let exhausted = false;
  try {
    await runWithDeadline(LANE_DEADLINE_MS, signal, async (laneSignal) => {
      while (!exhausted && next < end && items.length < limit) {
        const page = await provider.searchPage(
          session.compiled[lane.source].query,
          next,
          PHRASE_BATCH,
          session.context.sort,
          { signal: laneSignal, searchText: true }
        );
        laneSignal.throwIfAborted();
        items.push(...page.items.filter(matches));
        next += PHRASE_BATCH;
        exhausted = next >= page.total;
      }
    });
  } catch (error) {
    if (signal.aborted || next === start) throw error;
    lane.cutShort = true;
  }
  return { items, next: exhausted ? null : next };
}

/** Fetch one bounded chunk into a lane, after the applicability checks. */
async function fetchLane(
  session: UnifiedSession,
  lane: LaneState,
  signal: AbortSignal,
  pageLimit = DEFAULT_LIMIT
): Promise<void> {
  const compiled = session.compiled[lane.source];
  const skip = laneSkip(session, lane);
  if (skip) {
    lane.phase = skip.phase;
    lane.message = skip.message;
    lane.retryable = false;
    return;
  }
  const provider = doujinProviders[lane.source];
  const { details } = session;
  const limit = Math.min(Math.max(1, pageLimit), MAX_LIMIT);
  const opts = compiled.language ? { language: compiled.language } : undefined;
  const fetchChunk = async (laneSignal: AbortSignal): Promise<LaneChunk> => {
    if (provider.searchChunk) {
      return provider.searchChunk(
        compiled.query,
        typeof lane.continuation === "number" ? null : lane.continuation,
        limit,
        opts,
        laneSignal
      );
    }
    // Offset-based sources (hitomi/nhentai): a bounded slice of the exact
    // page they already expose; the continuation is a server-held offset.
    const offset = offsetOf(lane);
    const page = await provider.searchPage(
      compiled.query,
      offset,
      limit,
      session.context.sort,
      {
        signal: laneSignal,
        deferMetadata: details !== null,
      }
    );
    const exhausted = offset + limit >= page.total || page.items.length === 0;
    return {
      items: page.items,
      next: exhausted ? null : offset + page.items.length,
    };
  };
  try {
    const deadline = Date.now() + LANE_DEADLINE_MS;
    const chunk = compiled.phrases
      ? await fetchPhraseChunk(session, lane, compiled.phrases, limit, signal)
      : await runWithDeadline(LANE_DEADLINE_MS, signal, fetchChunk);
    const cands: Candidate[] = [];
    const awaiting = new Map<string, Candidate>();
    for (const item of chunk.items) {
      const pub = toPublicSearchResult(item);
      const cand: Candidate = { pub, rank: ++lane.rank, date: null };
      cands.push(cand);
      if (details && item.detailsPending && !awaiting.has(pub.galleryId)) {
        pub.detailsPending = true;
        awaiting.set(pub.galleryId, cand);
      }
    }
    if (details && awaiting.size)
      details.sink.track(
        fillDetails(
          session,
          lane.source,
          awaiting,
          details.sink,
          details.signal
        )
      );
    await dateCandidates(
      session,
      lane,
      cands,
      Math.min(DATE_ESTIMATE_BUDGET_MS, deadline - Date.now()),
      signal
    );
    lane.buffer.push(...cands);
    lane.continuation = chunk.next;
    lane.phase = chunk.next === null ? "exhausted" : "success";
    lane.message = compiled.note;
    lane.retryable = false;
  } catch (error) {
    const info = laneErrorInfo(error);
    lane.phase = info.phase;
    lane.message = info.message;
    lane.retryable = info.retryable && lane.retriesUsed < LANE_RETRY_LIMIT;
  }
}

/**
 * Date a chunk's cards for the Newest merge. A card without a date from its
 * source takes its estimate, else the previous card's date; at the start of
 * the chunk it takes the first date that follows. A chunk without any date
 * takes turns with the other lanes: holding it all to the date of the chunk
 * before would let it fill the page.
 */
async function dateCandidates(
  session: UnifiedSession,
  lane: LaneState,
  cands: readonly Candidate[],
  budgetMs: number,
  signal: AbortSignal
): Promise<void> {
  const undated: string[] = [];
  for (const cand of cands) {
    const stated = Date.parse(cand.pub.uploadedAt ?? "");
    if (Number.isNaN(stated)) undated.push(cand.pub.galleryId);
    else cand.date = stated;
  }
  const provider = doujinProviders[lane.source];
  const estimates =
    undated.length && isNewest(session) && provider.estimateUploadTimes
      ? await runWithDeadline(
          budgetMs,
          signal,
          async (estimateSignal) =>
            provider.estimateUploadTimes?.(undated, {
              signal: estimateSignal,
              waitBudgetMs: budgetMs,
            })
          // Without estimates the cards are still placed, just less exactly.
        ).catch(() => undefined)
      : undefined;
  for (const cand of cands)
    cand.date ??= estimates?.get(cand.pub.galleryId) ?? null;
  let date = cands.find((cand) => cand.date !== null)?.date ?? null;
  for (const cand of cands) date = cand.date ??= date;
}

/** How many items one chunk asks the lane's provider for. */
function laneChunkLimit(
  lane: LaneState,
  limit: number,
  streamedFirstPage: boolean
): number {
  return streamedFirstPage && lane.source === "hitomi"
    ? Math.min(limit, STREAMED_FIRST_PAGE_HITOMI_LIMIT)
    : limit;
}

// ---------------- grouping / placement ----------------

function toVariant(
  pub: PublicDoujinSearchResult,
  rank: number
): GalleryVariant {
  return {
    source: pub.source,
    galleryId: pub.galleryId,
    ...(pub.site ? { site: pub.site } : {}),
    title: pub.title,
    titleAlt: pub.titleAlt,
    groups: pub.groups,
    coverUrl: pub.coverUrl,
    url: pub.url,
    artists: pub.artists,
    language: pub.language,
    pageCount: pub.pageCount,
    uploadedAt: pub.uploadedAt,
    providerPosition: rank,
  };
}

function createEntry(
  session: UnifiedSession,
  cand: Candidate
): UnifiedSearchEntry {
  session.seq += 1;
  const entryId = `e${session.seq.toString(36)}-${cand.pub.source}`;
  const entry: UnifiedSearchEntry = {
    entryId,
    primary: cand.pub,
    variants: [toVariant(cand.pub, cand.rank)],
  };
  session.entries.set(entryId, entry);
  return entry;
}

function addVariant(
  session: UnifiedSession,
  entryId: string,
  cand: Candidate
): void {
  const entry = session.entries.get(entryId);
  if (!entry) return;
  entry.variants.push(toVariant(cand.pub, cand.rank));
  session.pendingUpdates.add(entryId);
}

/** An entry the session's identity or title index points at. */
function sessionEntry(
  session: UnifiedSession,
  entryId: string
): UnifiedSearchEntry {
  const entry = session.entries.get(entryId);
  if (!entry) throw new Error(`Search entry ${entryId} is not in its session`);
  return entry;
}

/** Let later galleries match this one on its entry. */
function indexWork(session: UnifiedSession, entryId: string, work: Work): void {
  const works = session.entryWorks.get(entryId);
  if (works) works.push(work);
  else session.entryWorks.set(entryId, [work]);
  for (const key of work.titles.keys) {
    const entries = session.titleToEntries.get(key);
    if (entries) entries.add(entryId);
    else session.titleToEntries.set(key, new Set([entryId]));
  }
}

/**
 * The first entry, in delivery order, whose every gallery is the same work as
 * this one: checking only one would let a copy that names no translator join
 * two that name different ones.
 */
function matchingEntry(session: UnifiedSession, work: Work): string | null {
  const titled = new Set<string>();
  for (const key of work.titles.keys)
    for (const entryId of session.titleToEntries.get(key) ?? [])
      if (session.entryWorks.get(entryId)?.every((w) => sameWork(w, work)))
        titled.add(entryId);
  if (!titled.size) return null;
  for (const entryId of session.entries.keys())
    if (titled.has(entryId)) return entryId;
  return null;
}

/**
 * Place one candidate: exact identity coalesces first, then the work it is a
 * copy of. Returns its entry when that is a new card to deliver, or null when
 * it joined a card already placed.
 */
function deliverCandidate(
  session: UnifiedSession,
  cand: Candidate
): UnifiedSearchEntry | null {
  const ident = identityKey(cand.pub.source, cand.pub.galleryId);
  const existingId = session.identityToEntry.get(ident);
  if (existingId) {
    addVariant(session, existingId, cand);
    return null;
  }
  // Without its details a card can't be matched yet.
  const work = cand.pub.detailsPending ? null : workOf(cand.pub);
  if (work) {
    const groupId = matchingEntry(session, work);
    if (groupId) {
      session.identityToEntry.set(ident, groupId);
      indexWork(session, groupId, work);
      addVariant(session, groupId, cand);
      return null;
    }
  }
  const entry = createEntry(session, cand);
  session.identityToEntry.set(ident, entry.entryId);
  if (work) indexWork(session, entry.entryId, work);
  return entry;
}

// ---------------- late details ----------------

/** Receives the details of cards sent without them. */
export interface UnifiedDetailsSink {
  onDetails(details: UnifiedSearchDetails): void;
  /** Work that may still call `onDetails`. It never rejects. */
  track(work: Promise<void>): void;
}

/**
 * Complete the candidates a lane returned without their artists and tags. One
 * still in its lane's buffer is placed like any other afterwards; one already
 * on a card updates that card, or joins the card it turns out to match. When
 * the details can't be had, the cards stay as they are, no longer pending.
 */
async function fillDetails(
  session: UnifiedSession,
  source: DoujinSource,
  awaiting: ReadonlyMap<string, Candidate>,
  sink: UnifiedDetailsSink,
  signal: AbortSignal
): Promise<void> {
  const rows =
    (await doujinProviders[source]
      .searchDetails?.([...awaiting.keys()], signal)
      .catch(() => undefined)) ?? [];
  if (signal.aborted) return;
  const complete = new Map(rows.map((row) => [row.galleryId, row]));
  const updates = new Set<UnifiedSearchEntry>();
  const removed: string[] = [];
  for (const [galleryId, { pub }] of awaiting) {
    const row = complete.get(galleryId);
    // Cards hold this object, so it is completed in place.
    Object.assign(pub, row && toPublicSearchResult(row));
    delete pub.detailsPending;
    const entryId = session.identityToEntry.get(identityKey(source, galleryId));
    if (!entryId) continue;
    const entry = sessionEntry(session, entryId);
    entry.variants = entry.variants.map((variant) =>
      variant.source === source && variant.galleryId === galleryId
        ? toVariant(pub, variant.providerPosition)
        : variant
    );
    const group = joinMatchingEntry(session, entry, pub);
    if (group) {
      updates.delete(entry);
      removed.push(entry.entryId);
    }
    updates.add(group ?? entry);
  }
  if (updates.size)
    sink.onDetails({
      updates: [...updates],
      removed,
      loadedUniqueCount: session.entries.size,
    });
}

/** Move an entry's variants to the entry its completed gallery matches and
 *  return that one, or null when the entry stays on its own. */
function joinMatchingEntry(
  session: UnifiedSession,
  entry: UnifiedSearchEntry,
  pub: PublicDoujinSearchResult
): UnifiedSearchEntry | null {
  // An entry that already takes part in matching keeps its place.
  if (session.entryWorks.has(entry.entryId)) return null;
  const work = workOf(pub);
  if (!work) return null;
  const groupId = matchingEntry(session, work);
  indexWork(session, groupId ?? entry.entryId, work);
  if (!groupId) return null;
  const group = sessionEntry(session, groupId);
  group.variants.push(...entry.variants);
  for (const variant of entry.variants)
    session.identityToEntry.set(
      identityKey(variant.source, variant.galleryId),
      groupId
    );
  session.entries.delete(entry.entryId);
  return group;
}

// ---------------- page production ----------------

/** Receives each provider's first results while the page is still running. */
export type UnifiedProgressListener = (progress: UnifiedSearchProgress) => void;

/** Take up to `quota` fresh cards from the front of one lane's buffer. */
function takeFromLane(
  session: UnifiedSession,
  lane: LaneState,
  quota: number,
  items: UnifiedSearchEntry[]
): UnifiedSearchEntry[] {
  const taken: UnifiedSearchEntry[] = [];
  while (taken.length < quota) {
    const cand = lane.buffer.shift();
    if (!cand) break;
    const entry = deliverCandidate(session, cand);
    if (entry) {
      taken.push(entry);
      items.push(entry);
    }
  }
  return taken;
}

/** Updates for cards already delivered, excluding cards sent alongside them. */
function drainUpdates(
  session: UnifiedSession,
  items: UnifiedSearchEntry[]
): UnifiedSearchEntry[] {
  const deliveredNow = items.length
    ? new Set(items.map((e) => e.entryId))
    : null;
  const updates: UnifiedSearchEntry[] = [];
  for (const entryId of session.pendingUpdates) {
    const entry = session.entries.get(entryId);
    if (!entry) continue;
    // Variants of entries delivered in this same message are already
    // reflected in `items`; only announce updates for earlier deliveries.
    if (deliveredNow?.has(entryId)) continue;
    updates.push(entry);
  }
  session.pendingUpdates.clear();
  return updates;
}

/**
 * First chunks for all idle lanes, concurrently. Without a listener the
 * caller interleaves them in source order once every lane settles. With one,
 * each lane's share of the page (an even split across the lanes that run) is
 * placed and reported the moment that lane answers, so a slow provider never
 * holds back a fast one; the page loop then tops up from the leftovers.
 * Under Newest the listener only hears each lane settle: the date merge
 * needs every lane's head, so no card is streamed.
 */
async function fetchIdleLanes(
  session: UnifiedSession,
  limit: number,
  signal: AbortSignal,
  items: UnifiedSearchEntry[],
  onProgress?: UnifiedProgressListener
): Promise<void> {
  const idle = session.lanes.filter((l) => l.phase === "idle");
  if (!idle.length) return;
  if (!onProgress) {
    await Promise.all(
      idle.map((lane) => fetchLane(session, lane, signal, limit))
    );
    return;
  }
  const running = new Set(idle.filter((lane) => !laneSkip(session, lane)));
  const share = Math.ceil(limit / Math.max(1, running.size));
  const report = (fresh: UnifiedSearchEntry[]) => {
    if (signal.aborted) return;
    onProgress({
      items: fresh,
      updates: drainUpdates(session, fresh),
      loadedUniqueCount: session.entries.size,
      providers: laneStatuses(session, running),
    });
  };
  // Skipped lanes settle without network work; announce them with the
  // lanes still searching so the client can show both straight away.
  await Promise.all(
    idle
      .filter((lane) => !running.has(lane))
      .map((lane) => fetchLane(session, lane, signal, limit))
  );
  report([]);
  // Newest places nothing until every lane has a head to compare, so its
  // lanes only flip their chips as they answer and fetch a full page.
  const streamCards = !isNewest(session);
  await Promise.all(
    [...running].map(async (lane) => {
      await fetchLane(
        session,
        lane,
        signal,
        laneChunkLimit(lane, limit, streamCards)
      );
      running.delete(lane);
      const fresh =
        streamCards && hasAnswered(lane)
          ? takeFromLane(
              session,
              lane,
              Math.min(share, limit - items.length),
              items
            )
          : [];
      report(fresh);
    })
  );
}

/**
 * Newest: a k-way merge on the lane heads, newest upload first. Each lane
 * keeps its Doujin Provider's order; only the heads are compared. A lane that has
 * run dry but can continue may hold a newer card than every head, so nothing
 * is placed until it has been fetched; once the extra-chunk budget is spent
 * the page ends short rather than risk placing cards out of order. A lane
 * checking for a phrase is the exception: it can stay dry for many pages, so
 * past the budget the other lanes go on without it, and its later matches join
 * the merge when they are found.
 */
async function mergeByDate(
  session: UnifiedSession,
  limit: number,
  signal: AbortSignal,
  items: UnifiedSearchEntry[]
): Promise<void> {
  let extraChunks = 0;
  while (items.length < limit) {
    const merging = session.lanes.filter(hasAnswered);
    const dry = merging.filter(
      (l) => l.phase === "success" && l.buffer.length === 0
    );
    const fetchable = dry.filter((l) => !l.cutShort);
    if (fetchable.length && extraChunks < MAX_EXTRA_CHUNKS_PER_REQUEST) {
      extraChunks += 1;
      await Promise.all(
        fetchable.map((lane) => fetchLane(session, lane, signal, limit))
      );
      continue;
    }
    if (dry.some((l) => !session.compiled[l.source].phrases)) break;
    const heads = merging.filter((l) => l.buffer.length > 0);
    const newest = Math.max(...heads.map((l) => laneHeadDate(l) ?? -Infinity));
    let next: LaneState | undefined;
    for (const lane of heads) {
      // A head without any date can't be compared, so it ties with the newest.
      if ((laneHeadDate(lane) ?? newest) !== newest) continue;
      if (!next || lane.lastMergedAt < next.lastMergedAt) next = lane;
    }
    const cand = next?.buffer.shift();
    if (!next || !cand) break;
    next.lastMergedAt = ++session.mergedCards;
    const entry = deliverCandidate(session, cand);
    if (entry) items.push(entry);
  }
}

function laneHeadDate(lane: LaneState): number | null {
  return lane.buffer[0]?.date ?? null;
}

async function producePage(
  session: UnifiedSession,
  limit: number,
  signal: AbortSignal,
  retrySource?: DoujinSource,
  onProgress?: UnifiedProgressListener
): Promise<UnifiedSearchPage> {
  session.lastUsedAt = Date.now();
  for (const lane of session.lanes) lane.cutShort = false;

  // Optional scoped retry: one failed/unavailable lane, at most once each.
  // A retry re-fetches only that lane and merges its new results into the
  // session; every other lane keeps its pending state for the next
  // continuation request.
  const retryLane = session.lanes.find(
    (l) => l.source === retrySource && l.retryable
  );
  if (retryLane) {
    retryLane.retriesUsed += 1;
    await fetchLane(session, retryLane, signal, limit);
    return finishPage(session, takeFromLane(session, retryLane, limit, []));
  }

  // Settled-result handling: each lane's outcome is recorded independently.
  const items: UnifiedSearchEntry[] = [];
  await fetchIdleLanes(session, limit, signal, items, onProgress);

  if (isNewest(session)) {
    await mergeByDate(session, limit, signal, items);
    return finishPage(session, items);
  }

  let extraChunks = 0;
  for (;;) {
    for (const lane of session.lanes) {
      if (items.length >= limit) break;
      const cand = hasAnswered(lane) ? lane.buffer.shift() : undefined;
      if (cand) {
        const entry = deliverCandidate(session, cand);
        if (entry) items.push(entry);
      }
    }
    if (items.length >= limit) break;
    // Buffers with leftovers are consumed on the next round without fetching.
    const buffered = session.lanes.some(
      (l) => hasAnswered(l) && l.buffer.length > 0
    );
    if (buffered) continue;
    const needing = session.lanes.filter(
      (l) => l.phase === "success" && l.buffer.length === 0 && !l.cutShort
    );
    if (!needing.length || extraChunks >= MAX_EXTRA_CHUNKS_PER_REQUEST) break;
    extraChunks += 1;
    await Promise.all(
      needing.map((lane) =>
        fetchLane(
          session,
          lane,
          signal,
          laneChunkLimit(lane, limit, onProgress !== undefined)
        )
      )
    );
  }

  return finishPage(session, items);
}

/**
 * The query a watch made from one lane is saved with, or "" when the lane
 * searched nothing to watch. A lane's language option is passed on, so a
 * Doujin Provider whose watch queries name their language (E-Hentai) writes
 * it back into the query. A lane that checks phrases itself offers none: a
 * watch would run its query without the check.
 */
function laneWatchQuery(session: UnifiedSession, source: DoujinSource): string {
  const { query, language, phrases } = session.compiled[source];
  if (phrases) return "";
  return query.trim() || (language && language !== "all")
    ? normalizeWatchQuery(source, query, language)
    : "";
}

/** Public lane states; lanes in `searching` are still waiting on their provider. */
function laneStatuses(
  session: UnifiedSession,
  searching: ReadonlySet<LaneState> = new Set()
): ProviderSearchStatus[] {
  return session.lanes.map((lane): ProviderSearchStatus => {
    if (searching.has(lane))
      return { source: lane.source, status: "searching", retryable: false };
    // Only lanes that actually ran, on a watchable Doujin Provider, can be
    // followed. A lane skipped only for the sort still can: watches check
    // newest-first whatever the search was sorted by.
    const ran = lane.phase === "idle" || hasAnswered(lane);
    const watchQuery =
      (ran || lane.phase === "not-applicable") &&
      canWatchDoujinSource(lane.source)
        ? laneWatchQuery(session, lane.source)
        : "";
    return {
      source: lane.source,
      status: lane.phase === "idle" ? "success" : lane.phase,
      ...(lane.message ? { message: lane.message } : {}),
      retryable: lane.retryable,
      ...(watchQuery ? { watchQuery } : {}),
    };
  });
}

/** Late details can join a placed card to another one. */
const withoutJoined = (
  session: UnifiedSession,
  entries: UnifiedSearchEntry[]
): UnifiedSearchEntry[] =>
  entries.filter((entry) => session.entries.has(entry.entryId));

function finishPage(
  session: UnifiedSession,
  placed: UnifiedSearchEntry[]
): UnifiedSearchPage {
  const items = withoutJoined(session, placed);
  const updates = drainUpdates(session, items);
  const providers = laneStatuses(session);

  // A lane that never ran (unconfigured account, uncompilable query, input
  // that does not apply) cannot block an exact total; failed lanes can.
  const applicable = session.lanes.filter(
    (l) =>
      !["not-applicable", "not-configured", "unsupported-query"].includes(
        l.phase
      )
  );
  const allExhausted =
    applicable.length > 0 &&
    applicable.every((l) => l.phase === "exhausted" && l.buffer.length === 0);
  // hasMore = another page can deliver new entries without an explicit retry.
  // Retryable failed lanes are surfaced through their status chips instead.
  const canYieldMore = session.lanes.some(
    (l) => (hasAnswered(l) && l.buffer.length > 0) || l.phase === "success"
  );
  const hasMore =
    canYieldMore && session.entries.size < MAX_ENTRIES_PER_SESSION;
  const retryablePending = session.lanes.some((l) => l.retryable);
  const nextCursor = hasMore || retryablePending ? issueCursor() : null;
  const response: UnifiedSearchPage = {
    items,
    updates,
    nextCursor,
    hasMore,
    loadedUniqueCount: session.entries.size,
    providers,
    ...(allExhausted ? { totalUnique: session.entries.size } : {}),
  };

  // Cursor bookkeeping: the cursor that produced this page becomes replayable;
  // the issued cursor names the next state.
  const producedFrom = session.nextCursor;
  if (producedFrom !== null) {
    session.servedCursor = producedFrom;
    registerKey(session, producedFrom);
  }
  session.lastResponse = response;
  session.nextCursor = nextCursor;
  if (nextCursor) registerKey(session, nextCursor);
  evictExpired();
  return response;
}

// ---------------- URL/ID resolution (single-provider, no broadcast) ----------------

async function produceUrlPage(
  source: DoujinSource,
  url: string,
  signal: AbortSignal
): Promise<UnifiedSearchPage> {
  const provider = doujinProviders[source];
  let gallery: DoujinSearchResult;
  try {
    gallery = await runWithDeadline(LANE_DEADLINE_MS, signal, () =>
      provider.getGallery(url)
    );
  } catch (error) {
    throw new UnifiedQueryError(laneErrorInfo(error).message);
  }
  const pub = toPublicSearchResult(gallery);
  const entry: UnifiedSearchEntry = {
    entryId: `e1-${source}`,
    primary: pub,
    variants: [toVariant(pub, 1)],
  };
  return {
    items: [entry],
    updates: [],
    nextCursor: null,
    hasMore: false,
    loadedUniqueCount: 1,
    providers: DOUJIN_SOURCES.map((s): ProviderSearchStatus =>
      s === source
        ? { source: s, status: "exhausted", retryable: false }
        : {
            source: s,
            status: "not-applicable",
            message:
              "This is a gallery URL for another source; it only resolves on its own provider.",
            retryable: false,
          }
    ),
    totalUnique: 1,
  };
}

// ---------------- public entry point ----------------

export interface UnifiedSearchRequest {
  query?: string;
  cursor?: string;
  retry?: string;
  limit?: number;
  /** A new search's order (default: Newest). A continuation's sort, when
   *  sent, must match the one its session was started with. */
  sort?: UnifiedSort;
  principal: string | null;
}

/**
 * `onProgress` streams a new search's first page per provider (see
 * fetchIdleLanes); continuations and URL lookups never report progress.
 * With a `details` sink, cards may be returned before their artists and tags;
 * without one, every result is complete.
 */
export async function runUnifiedSearch(
  req: UnifiedSearchRequest,
  signal: AbortSignal,
  onProgress?: UnifiedProgressListener,
  details?: UnifiedDetailsSink
): Promise<UnifiedSearchPage> {
  evictExpired();
  const lateDetails = details ? { sink: details, signal } : null;

  if (!req.cursor) {
    const query = req.query ?? "";
    const classification = classifyRawQuery(query);
    if (classification.kind === "ambiguous-id") {
      throw new UnifiedQueryError(
        "A bare numeric ID is ambiguous — every source uses numeric IDs. Choose that source under Search in, or paste the full gallery URL."
      );
    }
    if (classification.kind === "url") {
      return produceUrlPage(classification.source, classification.url, signal);
    }
    const parsed = parseCommonQuery(query);
    if (!parsed.query) throw new UnifiedQueryError(parsed.error);
    const session = newSession(
      query,
      req.sort ?? "default",
      req.principal,
      compileLanes(parsed.query)
    );
    session.details = lateDetails;
    return producePage(
      session,
      req.limit ?? DEFAULT_LIMIT,
      signal,
      undefined,
      onProgress
    );
  }

  const session = sessions.get(req.cursor);
  if (!session) {
    throw new UnifiedSessionError(
      "This search session has expired. Your query is kept — start the search again.",
      "expired"
    );
  }
  assertSessionLive(session, req.principal);
  if (req.sort !== undefined && req.sort !== session.context.sort) {
    throw new UnifiedSessionError(
      "This continuation belongs to another sort. Start the search again.",
      "stale"
    );
  }
  if (session.inflight) return session.inflight;
  if (session.servedCursor === req.cursor && session.lastResponse) {
    // Repeating the last served cursor replays the same response.
    const { lastResponse } = session;
    return {
      ...lastResponse,
      items: withoutJoined(session, lastResponse.items),
      updates: withoutJoined(session, lastResponse.updates),
    };
  }
  if (session.nextCursor !== req.cursor) {
    throw new UnifiedSessionError(
      "This continuation is stale. Start the search again to avoid skipping results.",
      "stale"
    );
  }
  const retrySource = isOneOf(DOUJIN_SOURCES, req.retry)
    ? req.retry
    : undefined;
  session.details = lateDetails;
  const work = producePage(
    session,
    req.limit ?? DEFAULT_LIMIT,
    signal,
    retrySource
  );
  session.inflight = work;
  try {
    return await work;
  } finally {
    session.inflight = null;
  }
}
