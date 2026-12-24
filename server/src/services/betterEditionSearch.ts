/**
 * Better Edition Search: starts from the Owned Copies in a scope, asks each
 * Doujin Provider once per artist and language for that artist's
 * uncensored-marked galleries, and stores the results the Better Edition
 * check accepts (docs/adr/0001-better-edition-search-queries-by-artist.md).
 *
 * The module owns candidate selection, grouping by artist, querying, the
 * memory of what was searched and the stored finds. The job executor, the
 * routes and the tests reach it only through the functions exported here. It
 * downloads, replaces and deletes nothing. Between calls it holds only the
 * brief cache of the finds lists (`betterEditionFindsCache.ts`).
 */
import path from "node:path";
import { countOf } from "../contracts/counts.js";
import { and, desc, eq, gte, inArray, isNotNull, isNull } from "drizzle-orm";
import {
  BETTER_EDITION_FAILURES_TO_STOP,
  BETTER_EDITION_MEMORY_DAYS,
  BETTER_EDITION_RESULT_LIMIT,
  describeArtistsSearched,
  describeImagesRefused,
  describeImagesUnavailable,
  describeLaneSkip,
  describeLaneStop,
  describeLimitReached,
  IMAGES_NOT_COMPARED,
  isImprovedCopies,
  LANE_SKIP_REASONS,
  LANE_STOP_REASONS,
  type BetterEditionFind,
  type BetterEditionFindPage,
  type BetterEditionFindView,
  type EditionMatch,
  type ImprovedCopy,
  type OwnedCopyRef,
  type BetterEditionSearchLaneStop,
  type BetterEditionSearchProviderSummary,
  type BetterEditionSearchSkip,
  type BetterEditionSearchSummary,
} from "../contracts/betterEditionSearch.js";
import type {
  BetterEditionLaneProgress,
  BetterEditionSearchProgress,
} from "../contracts/betterEditionSearchProgress.js";
import {
  DOUJIN_SOURCES,
  isDoujinSource,
  type DoujinSource,
} from "../contracts/doujin.js";
import {
  doujinProviderDescriptors,
  galleryKey,
} from "../contracts/doujinProviders/index.js";
import { isStringArray, parseJson } from "../contracts/guards.js";
import { pageSizeOf, type PageSize } from "../contracts/pageSize.js";
import { watchNeedsAccount } from "../contracts/watchRules.js";
import { getDb, schema, type Db } from "../db/index.js";
import {
  EhentaiUpstreamError,
  type EhentaiFailureKind,
} from "../downloader/ehentaiClient.js";
import {
  completedGalleryKeys,
  duplicateTasksByGallery,
} from "../downloader/duplicateTasks.js";
import { doujinProviders } from "../downloader/providers.js";
import type {
  DoujinProvider,
  DoujinSearchResult,
} from "../downloader/types.js";
import type { LogFn } from "../jobs/queue.js";
import { KavitaClient } from "../kavita/client.js";
import { owningLibraryMatcher } from "../kavita/libraryPaths.js";
import { batches } from "../lib/collections.js";
import { mapLimit } from "../lib/http.js";
import { fileOnDisk, folderHoldsEntries } from "../lib/storageLookups.js";
import type { KavitaLibrary, KavitaSeries } from "../kavita/types.js";
import {
  cachedBetterEditionFinds,
  invalidateBetterEditionFinds,
} from "./betterEditionFindsCache.js";
import {
  artistKey,
  asyncDiskLookup,
  galleryEdition,
  heldEditionKeys,
  isUncensoredArchive,
  languageKey,
  ownedGalleryKeys,
  rememberDuplicateLibraryRoots,
  scannedArchivePaths,
  searchResultIdentity,
  snapshotLibrary,
  type BetterEditionVerdicts,
  type GalleryIdentity,
  type LibraryArchives,
  type LibrarySnapshot,
} from "./galleryDuplicates.js";
import {
  matchesByCover,
  mayMatchByCover,
  uncensoredCopies,
} from "./coverMatches.js";
import { isAccountConfigured } from "./ehentaiAccount.js";
import {
  isNotCompared,
  noImageRequests,
  openImageComparison,
  type ImageAnswer,
  type ImageComparison,
  type ImageRequests,
  type ImageVerdict,
} from "./imageComparison.js";
import { kavitaConnectionKey } from "./kavitaState.js";
import { listOwnSeriesArchives } from "./seriesFiles.js";
import { pruneStoredFingerprints } from "./storedFingerprints.js";
import { getDownloaderSettings, getKavitaConnection } from "./settings.js";

/** Whether an archive path belongs to the Owned Copies being searched for. */
type InScope = (archivePath: string) => boolean;
interface FolderScope {
  includesFolder(folder: string): Promise<boolean>;
}

/**
 * The Owned Copies a Better Edition Search starts from: one series
 * (`seriesScope()`) or Kavita libraries (`libraryScope()`).
 */
export interface BetterEditionSearchScope {
  /**
   * Find the scope's archives when the search starts, and make sure the
   * duplicate-library scan covers their folders. Throws a plain reason when
   * they cannot be found. `log` writes to the Task's log.
   */
  resolve(log: LogFn): Promise<InScope | FolderScope>;
  /**
   * Whether a search over this scope skips what the memory says was searched
   * recently. Either way the search records what it covered.
   */
  honoursMemory: boolean;
}

export interface BetterEditionSearchOptions {
  scope: BetterEditionSearchScope;
  /** Ignore the memory of what was searched, whatever the scope; the search still records what it covers. */
  searchEverythingAgain?: boolean;
  log: LogFn;
  /** Throws when the search was cancelled; called before every query. */
  checkCancelled?: () => void;
  /** Aborted on cancellation; handed to each Doujin Provider's paged search. */
  signal?: AbortSignal;
  /**
   * Told how far every lane is: once when the lanes are planned, then whenever
   * a lane gets through an artist, stops or finishes. Each report is the whole
   * picture, with the new finds so far, and the last one stands when the
   * search ends early.
   */
  onProgress?: (progress: BetterEditionSearchProgress) => void;
}

/**
 * The Doujin Providers searched: every one, each in its own lane. The lanes
 * run side by side; inside a lane the queries go out in planned order, at
 * whatever pace that Doujin Provider's adapter keeps, up to
 * `QUERIES_AT_ONCE` of them at a time.
 */
const LANES: readonly DoujinSource[] = DOUJIN_SOURCES;

/**
 * How many of a lane's queries may wait for an answer at once; one unless
 * named. Hitomi answers from static files it serves quickly, so a few overlap.
 * nHentai limits searches and artist listings apart, and its adapter uses
 * whichever is free sooner, so a few overlap there too: few, because a search
 * the user starts waits behind them. E-Hentai paces every request alike, so
 * overlapping only queues them; its queries ask for several artists instead.
 */
const QUERIES_AT_ONCE: Partial<Record<DoujinSource, number>> = {
  hitomi: 3,
  nhentai: 3,
};

/**
 * How many results of a query for several artists are read. Beyond it the
 * artists are asked about one by one, each up to its own limit.
 */
const JOINT_RESULT_LIMIT = 2 * BETTER_EDITION_RESULT_LIMIT;

/**
 * Why a Doujin Provider cannot be searched at all (one of
 * `LANE_SKIP_REASONS`), or null when it can. A Doujin Provider that needs the
 * E-Hentai account answers a search only while one is saved, on the site that
 * account selects; which ones need it is the rule watches go by.
 */
function skipReason(source: DoujinSource): string | null {
  return watchNeedsAccount(source) && !isAccountConfigured()
    ? LANE_SKIP_REASONS.noAccount
    : null;
}

const findsTable = schema.betterEditionFinds;

/** A write transaction: everything a query stores goes through one. */
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];
const connection = () => kavitaConnectionKey(getKavitaConnection().baseUrl);

/** Archive paths compare case-insensitively on Windows, exactly elsewhere. */
function pathKey(file: string): string {
  const resolved = path.resolve(file);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

/** A Kavita client, or a plain reason when no Kavita server is saved. */
function kavitaClient(): KavitaClient {
  const conn = getKavitaConnection();
  if (!conn.baseUrl || !conn.apiKey)
    throw new Error("Kavita is not configured");
  return new KavitaClient(conn.baseUrl, conn.apiKey);
}

/** Kavita's failure to answer, as the reason a search could not start. */
const kavitaDidNotAnswer = (what: string, error: unknown) =>
  new Error(
    `Kavita did not answer, so ${what} could not be found. Check that Kavita is running, then start the search again. (${error instanceof Error ? error.message : String(error)})`,
    { cause: error }
  );

/**
 * One series' archives. Also tells the duplicate-library scan about Kavita's
 * library folders, so the scan that follows covers them. Asking about one
 * series always gives a fresh answer, so this scope ignores the memory.
 */
export function seriesScope(seriesId: number): BetterEditionSearchScope {
  return { resolve: () => resolveSeries(seriesId), honoursMemory: false };
}

async function resolveSeries(seriesId: number): Promise<InScope> {
  const client = kavitaClient();
  let series: KavitaSeries;
  let libraries: KavitaLibrary[];
  try {
    [series, libraries] = await Promise.all([
      client.getSeriesById(seriesId),
      client.getLibraries(),
    ]);
  } catch (error) {
    throw kavitaDidNotAnswer("this series' archives", error);
  }
  rememberDuplicateLibraryRoots(libraries);
  const archives = await listOwnSeriesArchives(
    client,
    libraries,
    series,
    "root"
  );
  if (archives.dir === null) throw new Error(archives.reason);
  const keys = new Set(archives.files.map(pathKey));
  return (archivePath) => keys.has(pathKey(archivePath));
}

/**
 * Every archive that belongs to one of the given Kavita libraries. The folders
 * are read from Kavita when the search starts, and the duplicate-library scan
 * is told about them. An archive belongs to the library with the innermost
 * folder that contains it, so a library whose folder lies inside another's is
 * in scope only when it is itself named. An archive outside every library
 * folder is in no library, so it is never in scope. This scope honours the
 * memory.
 */
export function libraryScope(
  libraryIds: readonly number[]
): BetterEditionSearchScope {
  return {
    resolve: (log) => resolveLibraries(libraryIds, log),
    honoursMemory: true,
  };
}

async function resolveLibraries(
  libraryIds: readonly number[],
  log: LogFn
): Promise<FolderScope> {
  const client = kavitaClient();
  let libraries: KavitaLibrary[];
  try {
    libraries = await client.getLibraries();
  } catch (error) {
    throw kavitaDidNotAnswer("the libraries' folders", error);
  }
  rememberDuplicateLibraryRoots(libraries);
  // A library deleted from Kavita since it was ticked is left out.
  const ticked = libraries.filter((library) => libraryIds.includes(library.id));
  if (!ticked.length)
    throw new Error(
      "None of the ticked libraries exist in Kavita any more. Tick the libraries to search in Discover, under Better editions, then start the search again."
    );
  log(
    "info",
    `Searching ${countOf(ticked.length, "library", "libraries")}: ${ticked.map((library) => library.name).join(", ")}`
  );
  const gone = new Set(libraryIds).size - ticked.length;
  if (gone > 0)
    log(
      "info",
      `${countOf(gone, "ticked library is", "ticked libraries are")} no longer in Kavita and ${gone === 1 ? "was" : "were"} left out`
    );
  // Every library is matched, not only the ticked ones: an archive in an
  // unticked library whose folder lies inside a ticked one's is out of scope.
  const libraryOf = await owningLibraryMatcher(
    libraries,
    getDownloaderSettings().libraryPathMappings ?? []
  );
  return {
    async includesFolder(folder) {
      const library = await libraryOf(folder);
      return library !== undefined && ticked.includes(library);
    },
  };
}

/** The scan lists files, never links to them. Place each parent folder once
 * before filtering copies and committing finds synchronously. */
async function archiveScope(
  library: LibraryArchives,
  scope: FolderScope
): Promise<InScope> {
  const folders = new Set(
    library.missingMetadata.map((file) => path.dirname(file))
  );
  for (const copy of library.copies)
    if (copy.path) folders.add(path.dirname(copy.path));
  const inside = new Set<string>();
  await mapLimit([...folders], 16, async (folder) => {
    if (await scope.includesFolder(folder)) inside.add(folder);
  });
  return (file) => inside.has(path.dirname(file));
}

interface OwnedCopies {
  /** In-scope Owned Copies to search for: censored or unmarked, with a title and an artist. */
  eligible: GalleryIdentity[];
  /** In-scope Owned Copies left out for lack of title or artist metadata. */
  missingMetadata: number;
}

/** Whether a copy is one a Better Edition may improve on: censored, or not marked either way. */
function isEarlierEdition(copy: GalleryIdentity): boolean {
  const edition = galleryEdition(copy);
  return edition === "censored" || edition === "unmarked";
}

/**
 * The scope's Owned Copies, from the duplicate-library scan. Copies marked
 * uncensored, or with contradictory labels, are left out without comment.
 */
function ownedCopiesIn(
  library: LibraryArchives,
  inScope: InScope
): OwnedCopies {
  let missingMetadata = library.missingMetadata.filter(inScope).length;
  const eligible: GalleryIdentity[] = [];
  for (const copy of library.copies) {
    if (!copy.path || !inScope(copy.path)) continue;
    if (!isEarlierEdition(copy)) continue;
    if (!copy.title.trim() || !copy.artists.some(artistKey)) missingMetadata++;
    else eligible.push(copy);
  }
  // The scan stores archives in no fixed order; a run should not depend on it.
  const inPathOrder = eligible.toSorted((a, b) => {
    const ka = pathKey(a.path ?? ""),
      kb = pathKey(b.path ?? "");
    return ka < kb ? -1 : ka > kb ? 1 : 0;
  });
  return { eligible: inPathOrder, missingMetadata };
}

/** One query a lane sends: an artist's uncensored-marked galleries in one language. */
interface ArtistQuery {
  /** The artist as the first Owned Copy that names them, in path order, spells it. */
  artist: string;
  language: string;
  query: string;
  /** The Owned Copies the query covers: this artist's eligible copies in this language. */
  copies: GalleryIdentity[];
}

/**
 * A lane's queries: one per artist and language, however many copies the
 * artist has. A copy with no known language counts as being in the Doujin
 * Provider's default language. They are ordered by artist; where one search can
 * ask for several artists, by language first, because it has only one.
 */
function planQueries(
  source: DoujinSource,
  copies: readonly GalleryIdentity[]
): ArtistQuery[] {
  const descriptor = doujinProviderDescriptors[source];
  const byLanguage =
    doujinProviders[source].uncensoredArtistsQueries !== undefined;
  const spellings = new Map<string, string>();
  const planned = new Map<string, ArtistQuery>();
  for (const copy of copies) {
    const language = languageKey(copy.language) || descriptor.defaultLanguage;
    for (const name of copy.artists) {
      const key = artistKey(name);
      if (!key) continue;
      const id = byLanguage ? `${language} ${key}` : `${key} ${language}`;
      const known = planned.get(id);
      if (known) {
        if (!known.copies.includes(copy)) known.copies.push(copy);
        continue;
      }
      const artist = spellings.get(key) ?? name.trim();
      spellings.set(key, artist);
      planned.set(id, {
        artist,
        language,
        query: descriptor.uncensoredArtistQuery(artist, language),
        copies: [copy],
      });
    }
  }
  return [...planned.entries()]
    .toSorted(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([, query]) => query);
}

/*
 * The memory of what was searched: per Owned Copy, Doujin Provider and artist,
 * when a completed query last covered the copy. Keeping the artist apart lets
 * a search that stopped between two artists of one copy continue with the
 * second.
 */

const memoryTable = schema.betterEditionSearched;

/**
 * The version of the rule that decides what counts as a find. Raise it by one
 * in every release that lets a search find something it did not find before:
 * a record made with another version no longer counts, so the next search
 * covers every copy once more. When to raise it, and when not to, is under
 * "Memory" in docs/architecture.md.
 */
const MATCHING_RULE_VERSION = 2;

/**
 * The copies the memory holds as searched: under `searchedKey()`, the
 * metadata each was searched with.
 */
type Memory = ReadonlyMap<string, string>;

const searchedKey = (source: string, archivePath: string, artist: string) =>
  JSON.stringify([source, archivePath, artist]);

/**
 * The metadata of a copy that the search uses. Together with the archive's
 * location it identifies the copy to the memory: editing any of it makes the
 * copy new again.
 */
const searchedMetadata = (copy: GalleryIdentity) =>
  JSON.stringify([copy.title, copy.artists, copy.language ?? ""]);

/**
 * What the memory holds for the current Kavita server. A record that is too
 * old, or was made with another version of the matching rule, does not count.
 */
function readMemory(): Memory {
  const oldest = Date.now() - BETTER_EDITION_MEMORY_DAYS * 86_400_000;
  const rows = getDb()
    .select()
    .from(memoryTable)
    .where(
      and(
        eq(memoryTable.connectionKey, connection()),
        eq(memoryTable.ruleVersion, MATCHING_RULE_VERSION),
        gte(memoryTable.searchedAt, oldest)
      )
    )
    .all();
  return new Map(
    rows.map((row) => [
      searchedKey(row.source, row.archivePath, row.artist),
      row.metadataJson,
    ])
  );
}

/** Whether the memory covers every copy a query would cover, so the query can be skipped. */
function recentlySearched(
  memory: Memory,
  source: DoujinSource,
  planned: ArtistQuery
): boolean {
  const artist = artistKey(planned.artist);
  return planned.copies.every(
    (copy) =>
      copy.path !== undefined &&
      memory.get(searchedKey(source, copy.path, artist)) ===
        searchedMetadata(copy)
  );
}

/** Record that a completed query covered its copies. */
function rememberSearched(
  tx: Tx,
  source: DoujinSource,
  planned: ArtistQuery
): void {
  const artist = artistKey(planned.artist);
  const searchedAt = Date.now();
  for (const copy of planned.copies) {
    if (copy.path === undefined) continue;
    const searched = {
      metadataJson: searchedMetadata(copy),
      searchedAt,
      ruleVersion: MATCHING_RULE_VERSION,
    };
    tx.insert(memoryTable)
      .values({
        connectionKey: connection(),
        source,
        archivePath: copy.path,
        artist,
        ...searched,
      })
      .onConflictDoUpdate({
        target: [
          memoryTable.connectionKey,
          memoryTable.source,
          memoryTable.archivePath,
          memoryTable.artist,
        ],
        set: searched,
      })
      .run();
  }
}

/** A lane's queries, and what the memory spared it. */
interface LanePlan {
  queries: ArtistQuery[];
  /** Artists with no query to send, because the memory covers all their copies. */
  artistsRecentlySearched: number;
  /**
   * Set when the lane sends no query at all in this search: why, in plain
   * words that complete "Skipped: …". Its progress then reads as skipped.
   */
  skipped?: string;
}

const artistCount = (queries: readonly ArtistQuery[]) =>
  new Set(queries.map(({ artist }) => artistKey(artist))).size;

/** A lane's plan: its queries without those the memory covers. No memory means every query. */
function planLane(
  source: DoujinSource,
  copies: readonly GalleryIdentity[],
  memory: Memory | null
): LanePlan {
  const all = planQueries(source, copies);
  if (!all.length)
    return {
      queries: all,
      artistsRecentlySearched: 0,
      skipped: LANE_SKIP_REASONS.noCopies,
    };
  if (!memory) return { queries: all, artistsRecentlySearched: 0 };
  const queries = all.filter(
    (planned) => !recentlySearched(memory, source, planned)
  );
  return {
    queries,
    // An artist with a query left in one language is searched, not skipped.
    artistsRecentlySearched: artistCount(all) - artistCount(queries),
    ...(queries.length ? {} : { skipped: LANE_SKIP_REASONS.recentlySearched }),
  };
}

/** Where a lane stands before its first query: all its artists ahead of it, or skipped. */
function plannedProgress(
  source: DoujinSource,
  plan: LanePlan
): BetterEditionLaneProgress {
  return plan.skipped === undefined
    ? {
        source,
        state: "searching",
        artistsDone: 0,
        artistsTotal: artistCount(plan.queries),
      }
    : {
        source,
        state: "skipped",
        artistsDone: 0,
        artistsTotal: 0,
        reason: plan.skipped,
      };
}

/** The canonical key of a gallery or an Owned Copy: `<source>:<galleryId>`. */
const keyOf = ({ source, galleryId }: { source: string; galleryId: string }) =>
  galleryKey(source, galleryId);

/** What comparing one result's images said. */
interface ComparedResult {
  /** The verdict on each Owned Copy it was compared with, by archive path. */
  verdicts: ReadonlyMap<string, ImageVerdict>;
  /** The Owned Copies searched for that it improves on by its images, whatever the titles say. */
  byCover: CopyInScope[];
  /** The archives of the uncensored Owned Copies its images show the work of. With any, it is no find at all. */
  ownedUncensored: string[];
}
/** The results compared, by gallery (`keyOf()`). */
type ComparedResults = ReadonlyMap<string, ComparedResult>;

/** The typical page sizes of Owned Copies, by archive path; those not read are left out. */
type CopyPageSizes = ReadonlyMap<string, PageSize>;

/** What images say about one query's results and the Owned Copies its finds improve on. */
interface QueryImages {
  compared: ComparedResults;
  copySizes: CopyPageSizes;
}

/** Whether an answer rests on no image at all, so it says nothing about what an earlier search saw. */
const sawNothing = (answer: ImageAnswer | undefined) =>
  answer === "unread" || answer === "not-offered";

/**
 * What a match rests on after a search. An image that could not be read says
 * nothing, so what an earlier search saw of it still stands.
 */
function matchAfter(
  verdict: ImageVerdict | undefined,
  before: EditionMatch = "title"
): EditionMatch {
  if (!verdict) return before;
  if (verdict.cover === "same")
    return verdict.pages === "same" ? "pages" : "cover";
  // The pages were only looked at because the cover could not be compared again.
  if (before === "cover" && sawNothing(verdict.cover)) return before;
  if (verdict.pages === "same") return "pages";
  if (verdict.pages === "different") return "pages-different";
  return before !== "cover" && sawNothing(verdict.pages) ? before : "title";
}

/**
 * Whether a copy an earlier search found by its images stays named by a find
 * that this search didn't find for it: the copy was not compared, or an image
 * needed for it could not be read, and its metadata still allows the match.
 */
function matchStands(
  gallery: GalleryIdentity,
  { path: file, match }: ImprovedCopy,
  verdict: ImageVerdict | undefined,
  { copyAt }: SharedSearch
): boolean {
  if (!file || (match !== "cover" && match !== "pages")) return false;
  const copy = copyAt.get(file);
  if (!copy || !isEarlierEdition(copy) || !mayMatchByCover(gallery, copy))
    return false;
  if (!verdict || sawNothing(verdict.cover)) return true;
  return verdict.cover === "same" && sawNothing(verdict.pages);
}

/** The row of a stored find on the current Kavita server. */
const rowOfFind = ({ source, galleryId }: DoujinSearchResult) =>
  and(
    eq(findsTable.connectionKey, connection()),
    eq(findsTable.source, source),
    eq(findsTable.galleryId, galleryId)
  );

/** Archive paths a find's row holds as a JSON array. */
function storedPaths(json: string | null): string[] {
  const paths = json === null ? null : parseJson(json);
  return isStringArray(paths) ? paths : [];
}

/**
 * The uncensored copies that still hide a stored find which this search did
 * not rule out: those it could not compare with, or not well enough to tell.
 */
function stillOwnedUncensored(
  gallery: GalleryIdentity,
  before: readonly string[],
  verdicts: ReadonlyMap<string, ImageVerdict> | undefined,
  { uncensoredCopies: copiesOf }: SharedSearch
): string[] {
  if (!before.length) return [];
  const candidates = new Set(
    copiesOf(gallery).map(({ archivePath }) => archivePath)
  );
  return before.filter((file) => {
    const verdict = verdicts?.get(file);
    return candidates.has(file) && (!verdict || isNotCompared(verdict));
  });
}

/**
 * Keep with a stored find the uncensored copies its images showed the work of,
 * so that it is no longer listed. The row stays: it holds the dismissal, and
 * hides the other finds of its copies once the gallery is queued.
 */
function markOwnedUncensored(
  tx: Tx,
  result: DoujinSearchResult,
  archives: readonly string[]
): boolean {
  return (
    tx
      .update(findsTable)
      .set({ ownedUncensoredJson: JSON.stringify(archives) })
      .where(rowOfFind(result))
      .run().changes > 0
  );
}

/**
 * Store a find, or update the stored one. Returns whether the gallery is new.
 *
 * A find names the Owned Copies a search was asked about, never one it only
 * came across: of the copies the gallery improves on, those in this search's
 * scope, those an earlier search stored, and galleries on record with no
 * archive, which lie in no library. A copy in a library left out of every
 * search therefore never appears among the finds. A copy an earlier search
 * found by its images stays until this one sees otherwise (`matchStands()`).
 * Each copy is stored with what its match rests on and its page size. A page
 * size this search did not learn stays as an earlier one read it.
 */
function storeFind(
  tx: Tx,
  { result, improvesOn }: FoundEdition,
  { compared, copySizes }: QueryImages,
  search: SharedSearch
): boolean {
  const gallery = searchResultIdentity(result);
  const verdicts = compared.get(keyOf(result))?.verdicts;
  const stored = tx
    .select({
      id: findsTable.id,
      ownedCopiesJson: findsTable.ownedCopiesJson,
      ownedUncensoredJson: findsTable.ownedUncensoredJson,
    })
    .from(findsTable)
    .where(rowOfFind(result))
    .get();
  const before = stored ? parseJson(stored.ownedCopiesJson) : [];
  const named = new Map(
    (isImprovedCopies(before) ? before : []).map((copy) => [keyOf(copy), copy])
  );
  const found = new Set(improvesOn.map(keyOf));
  const verdictOn = (copy: OwnedCopyRef) =>
    copy.path ? verdicts?.get(copy.path) : undefined;
  const ownedCopies = improvesOn
    .filter(
      (copy) =>
        !copy.path || search.inScope(copy.path) || named.has(keyOf(copy))
    )
    .map((copy): ImprovedCopy => {
      const known = named.get(keyOf(copy));
      const pageSize =
        (copy.path && copySizes.get(copy.path)) || known?.pageSize;
      return {
        ...copy,
        match: matchAfter(verdictOn(copy), known?.match),
        ...(pageSize ? { pageSize } : {}),
      };
    })
    .concat(
      [...named.values()].filter(
        (copy) =>
          !found.has(keyOf(copy)) &&
          matchStands(gallery, copy, verdictOn(copy), search)
      )
    );
  const ownedUncensored = stillOwnedUncensored(
    gallery,
    storedPaths(stored?.ownedUncensoredJson ?? null),
    verdicts,
    search
  );
  const seen = {
    title: result.title,
    titleAlt: result.titleAlt ?? null,
    artistsJson: JSON.stringify(result.artists ?? []),
    language: result.language ?? null,
    pageCount: gallery.pageCount ?? null,
    ...(result.pageSize
      ? {
          pageWidth: result.pageSize.width,
          pageHeight: result.pageSize.height,
        }
      : {}),
    coverUrl: result.coverUrl ?? null,
    url: result.url ?? null,
    ownedCopiesJson: JSON.stringify(ownedCopies),
    ownedUncensoredJson: ownedUncensored.length
      ? JSON.stringify(ownedUncensored)
      : null,
  };
  if (stored) {
    tx.update(findsTable).set(seen).where(eq(findsTable.id, stored.id)).run();
    // Marked before the commit: should it roll back, a sweep at worst keeps the find.
    for (const refreshed of sweepsUnderway) refreshed.add(stored.id);
    return false;
  }
  tx.insert(findsTable)
    .values({
      connectionKey: connection(),
      source: result.source,
      galleryId: result.galleryId,
      foundAt: new Date().toISOString(),
      ...seen,
    })
    .run();
  return true;
}

/** An Owned Copy's archive in the search's scope. */
type CopyInScope = OwnedCopyRef & { path: string };

/** A result that is a find: a Better Edition of at least one Owned Copy in scope. */
interface FoundEdition {
  result: DoujinSearchResult;
  /** Every Owned Copy it improves on, by the check or by its images. */
  improvesOn: OwnedCopyRef[];
  /** The archives in scope among them. Never empty. */
  searchedFor: CopyInScope[];
}

/**
 * A query's finds: the results the Better Edition check accepts, and those
 * whose images show an Owned Copy under another title. A result whose work is
 * already owned uncensored, by its title or by its images, is none.
 */
function findsAmong(
  results: readonly DoujinSearchResult[],
  { better, held }: BetterEditionVerdicts,
  compared: ComparedResults,
  { inScope }: SharedSearch
): FoundEdition[] {
  return results.flatMap((result) => {
    const key = keyOf(result);
    const images = compared.get(key);
    if (held.has(key) || images?.ownedUncensored.length) return [];
    const byTitle = better.get(key)?.ownedCopies ?? [];
    const byCover = images?.byCover ?? [];
    const improvesOn = [
      ...byTitle,
      ...byCover.filter(
        ({ path: file }) => !byTitle.some((copy) => copy.path === file)
      ),
    ];
    const searchedFor = improvesOn.flatMap((copy) =>
      copy.path && inScope(copy.path) ? [{ ...copy, path: copy.path }] : []
    );
    return searchedFor.length ? [{ result, improvesOn, searchedFor }] : [];
  });
}

/** A result to compare, with the Owned Copies its title matches and the others its cover may. */
interface ResultToCompare {
  result: DoujinSearchResult;
  gallery: GalleryIdentity;
  byTitle: CopyInScope[];
  otherwise: CopyInScope[];
}

/**
 * The results of a query worth comparing: finds, with the Owned Copies
 * searched for, and results that may show one of the query's copies under
 * another title.
 */
function resultsToCompare(
  results: readonly DoujinSearchResult[],
  planned: ArtistQuery,
  verdicts: BetterEditionVerdicts,
  search: SharedSearch
): ResultToCompare[] {
  const found = new Map(
    findsAmong(results, verdicts, new Map(), search).map((find) => [
      find.result,
      find.searchedFor,
    ])
  );
  return results.flatMap((result) => {
    if (verdicts.held.has(keyOf(result))) return [];
    const gallery = searchResultIdentity(result);
    const byTitle = found.get(result) ?? [];
    const matched = new Set(byTitle.map((copy) => copy.path));
    const otherwise = planned.copies.flatMap((copy) =>
      copy.path && !matched.has(copy.path) && mayMatchByCover(gallery, copy)
        ? [
            {
              title: copy.title,
              source: copy.source,
              galleryId: copy.galleryId,
              path: copy.path,
              ...(copy.pageCount ? { pageCount: copy.pageCount } : {}),
            },
          ]
        : []
    );
    return byTitle.length || otherwise.length
      ? [{ result, gallery, byTitle, otherwise }]
      : [];
  });
}

/** Compare one result with the Owned Copies searched for and, should it be a find, with the uncensored ones. */
async function compareResult(
  { result, gallery, byTitle, otherwise }: ResultToCompare,
  images: ImageComparison,
  search: SharedSearch,
  requests: ImageRequests
): Promise<ComparedResult> {
  const verdicts = await images.compare(
    result,
    [
      ...byTitle.map((copy) => ({ archivePath: copy.path, titlesMatch: true })),
      ...otherwise.map((copy) => ({
        archivePath: copy.path,
        titlesMatch: false,
      })),
    ],
    requests
  );
  const byCover = otherwise.filter((copy) =>
    matchesByCover(verdicts.get(copy.path))
  );
  const uncensored =
    byTitle.length || byCover.length ? search.uncensoredCopies(gallery) : [];
  if (!uncensored.length) return { verdicts, byCover, ownedUncensored: [] };
  const owned = await images.compare(
    result,
    uncensored.map(({ archivePath, muchLonger }) => ({
      archivePath,
      titlesMatch: false,
      muchLonger,
    })),
    requests
  );
  return {
    verdicts: new Map([...verdicts, ...owned]),
    // Cancelled before it was known: the next search compares it again.
    byCover: search.signal?.aborted ? [] : byCover,
    ownedUncensored: [...owned].flatMap(([file, verdict]) =>
      matchesByCover(verdict) ? [file] : []
    ),
  };
}

/** Compare the images of a query's results with those of Owned Copies, where they can matter, counting the requests. */
async function compareResults(
  results: readonly DoujinSearchResult[],
  planned: ArtistQuery,
  search: SharedSearch,
  requests: ImageRequests
): Promise<ComparedResults> {
  const { images } = search;
  if (!images) return new Map();
  const toCompare = await search.withBetterEditions(
    results.map(searchResultIdentity),
    (found) => resultsToCompare(results, planned, found, search)
  );
  return new Map(
    await Promise.all(
      toCompare.map(
        async (asked) =>
          [
            keyOf(asked.result),
            await compareResult(asked, images, search, requests),
          ] as const
      )
    )
  );
}

/**
 * Read the page sizes of the Owned Copies a query's finds were searched for.
 * Only a find whose own page size is known has something to compare them with,
 * so no archive is opened for any other.
 */
async function measureCopies(
  results: readonly DoujinSearchResult[],
  compared: ComparedResults,
  search: SharedSearch
): Promise<CopyPageSizes> {
  const { images } = search;
  const measured = results.filter((result) => result.pageSize);
  if (!images || !measured.length) return new Map();
  const archives = await search.withBetterEditions(
    measured.map(searchResultIdentity),
    (found) =>
      new Set(
        findsAmong(measured, found, compared, search).flatMap(
          ({ searchedFor }) => searchedFor.map((copy) => copy.path)
        )
      )
  );
  const sizes = await Promise.all(
    [...archives].map(async (archive) => {
      const size = await images.copyPageSize(archive);
      return size ? ([[archive, size]] as const) : [];
    })
  );
  return new Map(sizes.flat());
}

/**
 * Commit one accepted query: compare the images of its results where they can
 * matter, read the page sizes of the copies its finds improve on, put the
 * results through the Better Edition check against the search's library
 * snapshot, then store the finds (Better Editions of at least one Owned Copy in
 * scope, by that check or by their images) and remember the copies the query
 * covered, in one transaction. A query with no finds is remembered all the
 * same; when any write fails, nothing of the query is kept, so the next search
 * sends it again. It also sends again a query whose images were being compared
 * or measured when the search was cancelled: its finds are kept, but not
 * remembered as searched, and this throws once they are stored. Likewise a
 * query whose image requests all failed, or one with an image the Doujin
 * Provider refused for having too many requests: its images were unavailable,
 * which says nothing about the query itself. Resolves to how many finds were
 * not stored before.
 *
 * The archives the check asks about are looked up on disk first, without
 * blocking; from the check to the commit it is synchronous, so lanes, or
 * queries of one lane, that run side by side never interleave their writes.
 */
async function commitQuery(
  source: DoujinSource,
  planned: ArtistQuery,
  listed: readonly DoujinSearchResult[],
  search: SharedSearch
): Promise<number> {
  const requests = noImageRequests();
  const compared = await compareResults(listed, planned, search, requests);
  const results = listed.map((result) => {
    const pageSize =
      result.pageSize ?? search.images?.listedPageSize(result, requests);
    return pageSize ? { ...result, pageSize } : result;
  });
  const copySizes = await measureCopies(results, compared, search);
  const cutShort = compared.size > 0 && search.signal?.aborted === true;
  const imagesUnavailable =
    requests.refused || (requests.failed > 0 && requests.answered === 0);
  const added = await search.withBetterEditions(
    results.map(searchResultIdentity),
    (found) =>
      storeQuery(
        source,
        cutShort || imagesUnavailable ? null : planned,
        results,
        findsAmong(results, found, compared, search),
        { compared, copySizes },
        search
      )
  );
  if (cutShort) {
    search.checkCancelled();
    search.signal?.throwIfAborted();
  }
  for (const [gallery, { verdicts }] of compared)
    if ([...verdicts.values()].some(isNotCompared))
      search.notCompared.add(gallery);
  if (imagesUnavailable)
    search.log(
      "info",
      (requests.refused ? describeImagesRefused : describeImagesUnavailable)(
        source,
        planned.artist,
        planned.language
      )
    );
  return added;
}

/**
 * Store what one query found, with what its images say of the finds stored
 * earlier, and remember what it covered, unless that is null (`commitQuery()`).
 */
function storeQuery(
  source: DoujinSource,
  covered: ArtistQuery | null,
  results: readonly DoujinSearchResult[],
  finds: readonly FoundEdition[],
  images: QueryImages,
  search: SharedSearch
): number {
  const added = getDb().transaction((tx) => {
    const stored = finds.filter((find) => storeFind(tx, find, images, search));
    for (const result of results) {
      const owned = images.compared.get(keyOf(result))?.ownedUncensored;
      if (owned?.length && markOwnedUncensored(tx, result, owned))
        search.wroteFinds = true;
    }
    if (covered) rememberSearched(tx, source, covered);
    return stored;
  });
  if (finds.length) search.wroteFinds = true;
  for (const { result, searchedFor } of added)
    search.log(
      "success",
      `Better edition found: ${result.title} improves on “${searchedFor[0].title}”`
    );
  search.newFinds += added.length;
  return added.length;
}

/** What one search shares between its lanes. */
interface SharedSearch {
  inScope: InScope;
  /** Better Edition verdicts against the library as the search found it when it started (`LibrarySnapshot`). */
  withBetterEditions: LibrarySnapshot["withBetterEditions"];
  /** The library's Owned Copies, by archive path. */
  copyAt: ReadonlyMap<string, GalleryIdentity>;
  /** The uncensored Owned Copies whose images may show a gallery's work, whatever their library. */
  uncensoredCopies: ReturnType<typeof uncensoredCopies>;
  /** Compares the images of galleries and Owned Copies; null when images cannot be read here. */
  images: ImageComparison | null;
  /** The galleries that failed images kept from being compared (`keyOf()`). */
  notCompared: Set<string>;
  log: LogFn;
  checkCancelled: () => void;
  signal?: AbortSignal;
  newFinds: number;
  /** Includes refreshes of existing finds that may change the copies they name. */
  wroteFinds: boolean;
  /** Report every lane's progress as it stands; a lane calls it after changing its own. */
  reportProgress: () => void;
  /** Set when a lane threw, which fails the search: the other lanes stop before their next query. */
  stopped: boolean;
}

/**
 * What E-Hentai can answer that makes the next query pointless, or harmful:
 * each is a refusal that lasts, where an outage may be over by the next
 * artist.
 */
const EHENTAI_REFUSALS: Partial<Record<EhentaiFailureKind, string>> = {
  quota: LANE_STOP_REASONS.quota,
  banned: LANE_STOP_REASONS.banned,
  "rate-limited": LANE_STOP_REASONS.rateLimited,
  denied: LANE_STOP_REASONS.denied,
};

/**
 * Why a lane stops after a failed query (one of `LANE_STOP_REASONS`), or
 * null when it goes on to its next artist. A lane stops at once when its
 * Doujin Provider refused the query for a reason that lasts, and after
 * several failed queries in a row whatever their reasons.
 */
function stopReasonAfter(failedInARow: number, error: unknown): string | null {
  const refusal =
    error instanceof EhentaiUpstreamError
      ? EHENTAI_REFUSALS[error.kind]
      : undefined;
  if (refusal) return refusal;
  return failedInARow >= BETTER_EDITION_FAILURES_TO_STOP
    ? LANE_STOP_REASONS.failedInARow
    : null;
}

/** Report how a lane that ran out of queries, or gave up, ended. A skipped lane stays skipped. */
function endLane(
  progress: BetterEditionLaneProgress,
  stopped: BetterEditionSearchLaneStop | null,
  search: SharedSearch
): void {
  if (progress.state !== "searching") return;
  progress.state = stopped ? "stopped" : "done";
  if (stopped) progress.reason = stopped.reason;
  search.reportProgress();
}

/** A Doujin Provider's paged search, ready to call. */
type PagedSearch = NonNullable<DoujinProvider["searchPage"]>;

/** A Doujin Provider's paged search; a Doujin Provider without one is a fault, not a failed query. */
function pagedSearch(provider: DoujinProvider): PagedSearch {
  if (!provider.searchPage)
    throw new Error(`${provider.name} has no paged search`);
  return provider.searchPage.bind(provider);
}

/** How a query sent to a Doujin Provider ended. */
type QueryAnswer =
  | { ok: true; page: { items: DoujinSearchResult[]; total: number } }
  | { ok: false; error: unknown };

/** Send one query; however it ends, the answer says how instead of throwing. */
function sendQuery(
  searchPage: PagedSearch,
  query: string,
  signal: AbortSignal | undefined,
  limit = BETTER_EDITION_RESULT_LIMIT
): Promise<QueryAnswer> {
  return new Promise<Awaited<ReturnType<PagedSearch>>>((resolve) =>
    resolve(
      searchPage(
        query,
        0,
        limit,
        undefined,
        // A result read without its artists can never be a find, so a query
        // that returned one has not covered its copies: it fails instead.
        // Only whether the artist has more than the limit matters, so no
        // page is read just to count the results exactly.
        { signal, requireMetadata: true, exactTotal: false }
      )
    )
  ).then(
    (page) => ({ ok: true, page }),
    (error: unknown) => ({ ok: false, error })
  );
}

/** One search for several artists: the queries it covers, and those it sends. */
interface JointSearch {
  planned: ArtistQuery[];
  queries: string[];
}

/** The most artists from `from` on that one search can ask for, with its queries; null when it can't ask for even one. */
function jointSearch(
  provider: DoujinProvider,
  queries: readonly ArtistQuery[],
  from: number,
  most: number
): JointSearch | null {
  const { language } = queries[from];
  let joint: JointSearch | null = null;
  for (let count = 1; count <= most; count++) {
    const planned = queries.slice(from, from + count);
    if (planned.length < count || planned[count - 1].language !== language)
      break;
    const texts = provider.uncensoredArtistsQueries?.(
      planned.map(({ artist }) => artist),
      language
    );
    if (!texts) break;
    joint = { planned, queries: texts };
  }
  return joint;
}

/**
 * Ask for several artists at once and tell their results apart. Resolves to an
 * answer for each, or to null when they have to be asked about one by one: the
 * search failed, which says nothing about any one of them, or found more than
 * is read. A refusal that lasts is every artist's answer.
 */
async function sendJointly(
  searchPage: PagedSearch,
  { planned, queries }: JointSearch,
  signal: AbortSignal | undefined
): Promise<QueryAnswer[] | null> {
  const alone = planned.length === 1;
  const limit = alone ? BETTER_EDITION_RESULT_LIMIT : JOINT_RESULT_LIMIT;
  const results = new Map<string, DoujinSearchResult>();
  let cutShort = false;
  for (const query of queries) {
    const answer = await sendQuery(searchPage, query, signal, limit);
    if (!answer.ok)
      return alone ||
        signal?.aborted ||
        stopReasonAfter(1, answer.error) !== null
        ? planned.map(() => answer)
        : null;
    for (const result of answer.page.items) results.set(keyOf(result), result);
    if (answer.page.total > limit) {
      if (!alone) return null;
      cutShort = true;
    }
  }
  const items = [...results.values()];
  if (alone)
    return [
      {
        ok: true,
        page: {
          items,
          total: cutShort ? Math.max(items.length, limit + 1) : items.length,
        },
      },
    ];
  const asked = new Set(planned.map(({ artist }) => artistKey(artist)));
  return planned.map(({ artist }) => {
    const key = artistKey(artist);
    const own = items.filter(({ artists }) => {
      const named = artists.map(artistKey);
      // A result credited to none of them could be any one's.
      return named.includes(key) || !named.some((name) => asked.has(name));
    });
    return { ok: true, page: { items: own, total: own.length } };
  });
}

/**
 * One Doujin Provider's lane: its queries sent in planned order, up to
 * `QUERIES_AT_ONCE` waiting for an answer at a time; whichever of them is
 * answered, the next is sent, so a slow query holds up no other. Answers may
 * arrive in any order, but the lane accepts them in planned order: only then
 * is a query stored, remembered, counted as a failure in a row, and reported.
 * A query answered past the point where the lane stopped is never accepted,
 * so the next search sends it again, and no query is sent past a point the
 * answers already show the lane will stop at.
 *
 * Where one search can ask for several artists, it covers as many of the next
 * queries as fit and counts as one of those waiting. Each of them is then
 * accepted by itself. Should the search fail or find too much, they are sent
 * again one by one, before anything else, so failures count as they always do.
 *
 * A failed query is a warning and the lane goes on; a lane that stops early
 * says so in its summary and leaves the other lanes running. The lane throws
 * only for cancellation and for faults that are not the Doujin Provider's,
 * and never before every query it sent has been answered.
 */
async function runLane(
  source: DoujinSource,
  { queries, artistsRecentlySearched }: LanePlan,
  progress: BetterEditionLaneProgress,
  search: SharedSearch
): Promise<BetterEditionSearchProviderSummary> {
  const provider = doujinProviders[source];
  const searchPage = queries.length ? pagedSearch(provider) : null;
  const searched = new Set<string>();
  const limitReached = new Map<string, string>();
  let failed = 0;
  let failedInARow = 0;
  let stopReason: string | null = null;
  // An artist is done once the last query for them is, however they ended.
  const lastQueryFor = new Map(
    queries.map(({ artist }, index) => [artistKey(artist), index])
  );
  const markQuerySent = (index: number) => {
    if (lastQueryFor.get(artistKey(queries[index].artist)) !== index) return;
    progress.artistsDone++;
    search.reportProgress();
  };

  // The queries sent and not yet accepted, by planned index. They are sent in
  // planned order, and no more are waiting for an answer at once than the
  // lane allows: whichever of them is answered, the next is sent, however
  // long an earlier one takes.
  // A null answer means that the query is sent again by itself.
  const waiting = new Map<number, Promise<QueryAnswer | null>>();
  const sendAlone: number[] = [];
  const atOnce = QUERIES_AT_ONCE[source] ?? 1;
  let sent = 0;
  let unanswered = 0;
  // Set once the lane has ended: nothing more is sent.
  let ended = false;
  // Whether each answered query failed, and the last query the lane can get
  // to whatever the queries still unanswered say: one whose failure stops the
  // lane on its own, or that ends a run of failures long enough to stop it.
  // Nothing past it is sent.
  const failedAt = new Map<number, boolean>();
  let lastReachable = Infinity;
  const noteAnswer = (index: number, answer: QueryAnswer) => {
    failedAt.set(index, !answer.ok);
    if (answer.ok) return;
    if (stopReasonAfter(1, answer.error) !== null) {
      lastReachable = Math.min(lastReachable, index);
      return;
    }
    const run = BETTER_EDITION_FAILURES_TO_STOP;
    for (let first = index - run + 1; first <= index; first++) {
      let failedRun = true;
      for (let at = first; at < first + run; at++)
        if (failedAt.get(at) !== true) failedRun = false;
      if (failedRun) lastReachable = Math.min(lastReachable, first + run - 1);
    }
  };
  const maySend = () =>
    !ended &&
    !search.stopped &&
    (sendAlone.at(0) ?? sent) < queries.length &&
    (sendAlone.at(0) ?? sent) <= lastReachable &&
    unanswered < atOnce;
  const sendMore = () => {
    if (!searchPage) return;
    while (maySend()) {
      try {
        search.checkCancelled();
      } catch {
        // Cancelled: nothing more is sent, and the lane throws once it has
        // accepted what it can.
        return;
      }
      const again = sendAlone.shift();
      const from = again ?? sent;
      const joint = jointSearch(
        provider,
        queries,
        from,
        again === undefined ? queries.length : 1
      );
      const count = joint?.planned.length ?? 1;
      if (again === undefined) sent += count;
      unanswered++;
      const answers = joint
        ? sendJointly(searchPage, joint, search.signal)
        : sendQuery(searchPage, queries[from].query, search.signal).then(
            (answer) => [answer]
          );
      const noted = answers.then((outcomes) => {
        answered(from, count, outcomes);
        return outcomes;
      });
      for (let at = 0; at < count; at++)
        waiting.set(
          from + at,
          noted.then((outcomes) => outcomes?.[at] ?? null)
        );
    }
  };
  // An answer frees its search's place: the next one is sent at once.
  const answered = (
    from: number,
    count: number,
    outcomes: QueryAnswer[] | null
  ) => {
    unanswered--;
    for (let at = 0; at < count; at++)
      if (outcomes) noteAnswer(from + at, outcomes[at]);
      else {
        waiting.delete(from + at);
        sendAlone.push(from + at);
      }
    sendMore();
  };

  // Set when another lane's fault ended this one before its last query.
  let interrupted = false;
  try {
    for (const [index, planned] of queries.entries()) {
      sendMore();
      // Asked for beside others at first, and then perhaps by itself.
      const outcome =
        (await waiting.get(index)) ?? (await waiting.get(index)) ?? null;
      if (!outcome) {
        // Nothing more was sent: the search was cancelled, or another lane's
        // fault ended it.
        search.checkCancelled();
        interrupted = true;
        break;
      }
      waiting.delete(index);
      if (!outcome.ok) {
        // A query interrupted by cancellation fails in the adapter's own way.
        search.checkCancelled();
        if (search.signal?.aborted) throw outcome.error;
        // A failed query is this Doujin Provider's trouble, not the search's:
        // nothing is stored or remembered for it, and the lane goes on.
        failed++;
        search.log(
          "warn",
          `${provider.name}: the search for ${planned.artist} (${planned.language}) failed: ${outcome.error instanceof Error ? outcome.error.message : String(outcome.error)}`
        );
        markQuerySent(index);
        stopReason = stopReasonAfter(++failedInARow, outcome.error);
        if (stopReason) break;
        continue;
      }
      failedInARow = 0;
      const { page } = outcome;
      await commitQuery(
        source,
        planned,
        page.items.slice(0, BETTER_EDITION_RESULT_LIMIT),
        search
      );
      const artist = artistKey(planned.artist);
      searched.add(artist);
      markQuerySent(index);
      if (
        page.total > BETTER_EDITION_RESULT_LIMIT &&
        !limitReached.has(artist)
      ) {
        limitReached.set(artist, planned.artist);
        search.log("info", describeLimitReached(source, [planned.artist]));
      }
    }
  } finally {
    // Whatever ended the lane, nothing it sent is still out when it ends.
    // What these queries answer is not accepted.
    ended = true;
    await Promise.all(waiting.values());
  }
  search.log(
    "info",
    describeArtistsSearched({
      source,
      artistsSearched: searched.size,
      artistsRecentlySearched,
    })
  );
  const stopped: BetterEditionSearchLaneStop | null =
    stopReason === null
      ? null
      : {
          reason: stopReason,
          artistsLeft: new Set(
            queries
              .map((planned) => artistKey(planned.artist))
              .filter((artist) => !searched.has(artist))
          ).size,
        };
  if (stopped) search.log("warn", describeLaneStop(source, stopped));
  if (!interrupted) endLane(progress, stopped, search);
  return {
    source,
    artistsSearched: searched.size,
    ...(artistsRecentlySearched ? { artistsRecentlySearched } : {}),
    limitReached: [...limitReached.values()],
    ...(failed ? { failed } : {}),
    ...(stopped ? { stopped } : {}),
  };
}

/** The search's image comparison, or null when it has to run on metadata alone; the log then says why. */
async function comparisonFor(
  { signal, log }: BetterEditionSearchOptions,
  { copies }: LibraryArchives
): Promise<ImageComparison | null> {
  const stamps = new Map(copies.map((copy) => [copy.path, copy.stamp]));
  try {
    return await openImageComparison((file) => stamps.get(file), signal);
  } catch (error) {
    // The decoder's message goes on with installation advice, line after line.
    const [reason] = String(
      error instanceof Error ? error.message : error
    ).split("\n", 1);
    log("warn", `${IMAGES_NOT_COMPARED}: ${reason}`);
    return null;
  }
}

/**
 * Run a Better Edition Search for a scope and store what it finds. The
 * library is scanned and its duplicate checker built once, when the search
 * starts, and every lane checks its results against that snapshot. Finds are
 * written as each query completes, together with the memory of that query,
 * so a search that stops early keeps them and the next one goes on from there.
 */
export async function runBetterEditionSearch(
  options: BetterEditionSearchOptions
): Promise<BetterEditionSearchSummary> {
  const scope = await options.scope.resolve(options.log);
  const library = await snapshotLibrary();
  const inScope =
    typeof scope === "function" ? scope : await archiveScope(library, scope);
  const { eligible, missingMetadata } = ownedCopiesIn(library, inScope);
  options.log(
    "info",
    `${countOf(eligible.length, "copy", "copies")} to search for${missingMetadata ? `; ${countOf(missingMetadata, "copy", "copies")} left out for lack of title or artist metadata` : ""}`
  );
  const memory =
    options.scope.honoursMemory && !options.searchEverythingAgain
      ? readMemory()
      : null;
  // Planned before any lane starts, so the first report covers every lane.
  const planned = LANES.map((source) => {
    const unavailable = skipReason(source);
    const plan: LanePlan =
      unavailable === null
        ? planLane(source, eligible, memory)
        : { queries: [], artistsRecentlySearched: 0, skipped: unavailable };
    return {
      source,
      plan,
      progress: plannedProgress(source, plan),
      unavailable,
    };
  });
  const search: SharedSearch = {
    inScope,
    withBetterEditions: library.withBetterEditions,
    copyAt: new Map(
      library.copies.flatMap((copy) => (copy.path ? [[copy.path, copy]] : []))
    ),
    uncensoredCopies: uncensoredCopies(library.copies),
    images: await comparisonFor(options, library),
    notCompared: new Set(),
    log: options.log,
    checkCancelled: options.checkCancelled ?? (() => {}),
    signal: options.signal,
    newFinds: 0,
    wroteFinds: false,
    reportProgress: () =>
      options.onProgress?.({
        lanes: planned.map(({ progress }) => ({ ...progress })),
        newFinds: search.newFinds,
      }),
    stopped: false,
  };
  search.reportProgress();
  // A Doujin Provider that cannot be searched has no lane to run: the summary
  // lists it as skipped, and its progress already reads so.
  const skipped: BetterEditionSearchSkip[] = [];
  for (const { source, unavailable } of planned) {
    if (unavailable === null) continue;
    skipped.push({ source, reason: unavailable });
    options.log("info", describeLaneSkip({ source, reason: unavailable }));
  }
  // Every lane is waited for, so nothing is still writing when the search ends.
  const lanes = await Promise.allSettled(
    planned
      .filter(({ unavailable }) => unavailable === null)
      .map(async ({ source, plan, progress }) => {
        try {
          return await runLane(source, plan, progress, search);
        } catch (error) {
          search.stopped = true;
          throw error;
        }
      })
  );
  // Publish committed changes once, including partial results on cancellation
  // or failure. Dismissals and other independent writes still clear immediately.
  if (search.wroteFinds) invalidateBetterEditionFinds();
  const providers: BetterEditionSearchProviderSummary[] = [];
  for (const lane of lanes) {
    if (lane.status === "fulfilled") {
      providers.push(lane.value);
      continue;
    }
    // A query interrupted by cancellation fails in the adapter's own way.
    search.checkCancelled();
    throw lane.reason;
  }
  return {
    providers,
    ...(skipped.length ? { skipped } : {}),
    ...(search.images ? {} : { imagesNotCompared: true }),
    ...(search.notCompared.size
      ? { galleriesNotCompared: search.notCompared.size }
      : {}),
    newFinds: search.newFinds,
    missingMetadata,
  };
}

/**
 * Whether a found gallery is owned or downloaded, so nothing is left to
 * review, over one snapshot of what H-Tosho owns and has downloaded.
 */
function acquiredRule(): (find: {
  source: string;
  galleryId: string;
}) => boolean {
  const owned = ownedGalleryKeys();
  const downloaded = completedGalleryKeys();
  return (find) => {
    const key = keyOf(find);
    return owned.has(key) || downloaded.has(key);
  };
}

/**
 * The archives that a find the user acquired or queued improves on, by
 * `pathKey()`, each with the keys of those finds. It reads every find of the
 * current Kavita server, whichever view it is in and however its title is
 * written. A failed or cancelled download is not queued any more.
 */
function archivesTaken(): ReadonlyMap<string, ReadonlySet<string>> {
  const owned = ownedGalleryKeys();
  const downloads = duplicateTasksByGallery();
  const taken = new Map<string, Set<string>>();
  const rows = getDb()
    .select({
      source: findsTable.source,
      galleryId: findsTable.galleryId,
      ownedCopiesJson: findsTable.ownedCopiesJson,
    })
    .from(findsTable)
    .where(eq(findsTable.connectionKey, connection()))
    .all();
  for (const row of rows) {
    const key = keyOf(row);
    if (!owned.has(key) && !downloads.has(key)) continue;
    for (const file of archivesNamed(row.ownedCopiesJson)) {
      const finds = taken.get(file);
      if (finds) finds.add(key);
      else taken.set(file, new Set([key]));
    }
  }
  return taken;
}

/** The archives a stored find improves on, by `pathKey()`. */
function archivesNamed(ownedCopiesJson: string): string[] {
  const copies = parseJson(ownedCopiesJson);
  return (isImprovedCopies(copies) ? copies : []).flatMap((copy) =>
    copy.path ? [pathKey(copy.path)] : []
  );
}

/**
 * A stored find as the Better Edition check reads it. Its tags were not kept;
 * every find was marked uncensored when it was stored.
 */
function findIdentity({ find, titleAlt }: StoredFind): GalleryIdentity {
  return {
    source: find.source,
    galleryId: find.galleryId,
    title: find.title,
    ...(titleAlt === null ? {} : { titleAlt }),
    artists: find.artists,
    language: find.language,
    ...(find.pageCount === null ? {} : { pageCount: find.pageCount }),
    edition: "uncensored",
  };
}

/** A stored find's row, with the Owned Copies it names, before the archives are looked up. */
interface StoredFind {
  find: Omit<BetterEditionFind, "ownedCopies">;
  /** Only compared, never shown. */
  titleAlt: string | null;
  ownedCopies: ImprovedCopy[];
  /** The archives of the uncensored copies its images showed the work of. */
  ownedUncensored: string[];
}

/**
 * The finds in a view on the current Kavita server, each with the Owned
 * Copies it improves on that still exist: those waiting to be reviewed, newest
 * first, or those the user dismissed, latest dismissal first. In either view a
 * find is left out once its gallery is owned or downloaded, once none of the
 * archives it improves on exist any more, once one of them is known to be
 * uncensored itself, while another copy of its work is held in the same or an
 * uncensored edition, as its title (`heldEditionKeys()`) or a search's image
 * comparison says, and while each of those archives has another find that is owned, downloaded or
 * queued (`archivesTaken()`), which needs no matching title: the same work
 * found on a second Doujin Provider is no Better Edition any more
 * once the first one is downloaded.
 *
 * The rules are applied when the finds are read, so a find stops being listed
 * the moment a rule hides it, without its row being touched. The archives are
 * looked up on disk asynchronously, each once, so a slow share holds up only
 * this list.
 */
export async function listBetterEditionFinds(
  view: BetterEditionFindView = "waiting"
): Promise<BetterEditionFind[]> {
  const rows = getDb()
    .select()
    .from(findsTable)
    .where(
      and(
        eq(findsTable.connectionKey, connection()),
        view === "dismissed"
          ? isNotNull(findsTable.dismissedAt)
          : isNull(findsTable.dismissedAt)
      )
    )
    .orderBy(
      desc(view === "dismissed" ? findsTable.dismissedAt : findsTable.foundAt),
      desc(findsTable.id)
    )
    .all();
  const acquired = acquiredRule();
  const stored: StoredFind[] = [];
  for (const row of rows) {
    if (!isDoujinSource(row.source) || acquired(row)) continue;
    const artists = parseJson(row.artistsJson);
    const copies = parseJson(row.ownedCopiesJson);
    const pageSize = pageSizeOf(row.pageWidth, row.pageHeight);
    stored.push({
      find: {
        source: row.source,
        galleryId: row.galleryId,
        title: row.title,
        artists: isStringArray(artists) ? artists : [],
        language: row.language,
        pageCount: row.pageCount,
        ...(pageSize ? { pageSize } : {}),
        coverUrl: row.coverUrl,
        url: row.url,
        foundAt: row.foundAt,
      },
      titleAlt: row.titleAlt,
      ownedCopies: isImprovedCopies(copies) ? copies : [],
      ownedUncensored: storedPaths(row.ownedUncensoredJson),
    });
  }
  const disk = asyncDiskLookup();
  await disk.lookUp(
    stored.flatMap(({ ownedCopies, ownedUncensored }) => [
      ...ownedCopies.flatMap((copy) => (copy.path ? [copy.path] : [])),
      ...ownedUncensored,
    ])
  );
  const finds: StoredFind[] = [];
  for (const candidate of stored) {
    if (candidate.ownedUncensored.some((file) => disk.known(file))) continue;
    // A find is listed while an archive it improves on is on disk. A copy
    // without an archive (a gallery H-Tosho downloaded and keeps on record)
    // is named beside those archives and never lists a find on its own: no
    // search was asked about it, and it cannot be deleted from a library.
    const ownedCopies = candidate.ownedCopies.filter(
      (copy) => !copy.path || disk.known(copy.path)
    );
    if (ownedCopies.some((copy) => copy.path))
      finds.push({ ...candidate, ownedCopies });
  }
  // Every find is asked about, also those the archives will hide: a queued one
  // may hold the work of another by its title alone.
  const held = await heldEditionKeys(finds.map(findIdentity), disk);
  const taken = archivesTaken();
  return finds.flatMap(({ find, ownedCopies }) => {
    const key = keyOf(find);
    const hasAnother = ({ path: file }: ImprovedCopy) => {
      if (!file) return true;
      const others = taken.get(pathKey(file));
      return others !== undefined && (others.size > 1 || !others.has(key));
    };
    // A copy that was found to be uncensored since is not improved on.
    const nowUncensored = ownedCopies.some(
      ({ path: file }) => file && isUncensoredArchive(file)
    );
    return held.has(key) || nowUncensored || ownedCopies.every(hasAnother)
      ? []
      : [{ ...find, ownedCopies }];
  });
}

/** A view's list, worked out once for Home's count and every page (`betterEditionFindsCache.ts`). */
const cachedView = (view: BetterEditionFindView) =>
  cachedBetterEditionFinds(`${connection()}\n${view}`, () =>
    listBetterEditionFinds(view)
  );

/** One page of the finds in a view, with how many the view holds in all. */
export async function listBetterEditionFindsPage(page: {
  view?: BetterEditionFindView;
  offset: number;
  limit: number;
}): Promise<BetterEditionFindPage> {
  const finds = await cachedView(page.view ?? "waiting");
  return {
    items: finds.slice(page.offset, page.offset + page.limit),
    total: finds.length,
  };
}

/**
 * How many finds are waiting to be reviewed: the total of the waiting list's
 * pages, read from the same list, so the two never disagree.
 */
export async function countWaitingBetterEditionFinds(): Promise<number> {
  return (await cachedView("waiting")).length;
}

// The cache's lifetime is part of this module's interface. Writers outside
// the module clear the cache through `betterEditionFindsCache.ts` itself,
// which depends on nothing of the search.
export { betterEditionFindsCache } from "./betterEditionFindsCache.js";

// Dismissing and restoring are part of this module's interface.
export {
  dismissBetterEditionFinds,
  restoreBetterEditionFinds,
} from "./betterEditionFindDismissal.js";

/** `ask`, with each target asked about once and the answer reused. */
function askingEachOnce(
  ask: (target: string) => Promise<boolean>
): (target: string) => Promise<boolean> {
  const answers = new Map<string, Promise<boolean>>();
  return (target) => {
    let answer = answers.get(target);
    if (!answer) {
      answer = ask(target);
      answers.set(target, answer);
    }
    return answer;
  };
}

/**
 * What one sweep asks library storage, each archive and folder asked about
 * once, without blocking and within the server's limit on storage lookups
 * (`lib/storageLookups.ts`). A later sweep asks again: a share that was
 * unmounted may be back.
 */
function storageLookup() {
  return {
    /** Whether a file or folder is there. */
    exists: askingEachOnce(fileOnDisk),
    /** Whether a folder holds anything; an unreadable folder holds nothing. */
    holdsEntries: askingEachOnce(folderHoldsEntries),
  };
}
type StorageLookup = ReturnType<typeof storageLookup>;

/**
 * Whether an archive was deleted, as far as the disk can tell. A missing
 * archive whose nearest remaining folder is empty or unreadable is not counted:
 * that is what a library on an unmounted share looks like, and its archives
 * come back with it.
 */
async function archiveDeleted(
  file: string,
  storage: StorageLookup
): Promise<boolean> {
  if (await storage.exists(file)) return false;
  let dir = path.dirname(file);
  while (!(await storage.exists(dir))) {
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return storage.holdsEntries(dir);
}

/**
 * The finds each sweep underway has seen a search store again. A find stored
 * again was found for Owned Copies the search had just read, so what the sweep
 * learnt about its earlier ones no longer decides whether it is deleted.
 */
const sweepsUnderway = new Set<Set<number>>();

/** Finds a sweep looks at at once; their lookups share the server's limit. */
const FINDS_AT_ONCE = 16;

/** Every stored find, on any Kavita server, as a sweep reads it. */
const storedFinds = () =>
  getDb()
    .select({
      id: findsTable.id,
      connectionKey: findsTable.connectionKey,
      source: findsTable.source,
      galleryId: findsTable.galleryId,
      ownedCopiesJson: findsTable.ownedCopiesJson,
    })
    .from(findsTable)
    .all();

/**
 * Delete the stored finds that no list needs any more, on any Kavita server:
 * those with no archive left to improve on, each one deleted, and those whose
 * gallery is owned or downloaded. One of the latter is kept while a find that
 * may still be listed names one of its archives, because it is what hides that
 * find (`archivesTaken()`). Library storage is asked without blocking, so a
 * slow share holds up nothing else; what is deleted is then decided from the
 * finds and downloads as they stand after that wait.
 */
async function pruneFinds(storage: StorageLookup): Promise<void> {
  const refreshed = new Set<number>();
  sweepsUnderway.add(refreshed);
  try {
    const acquiredBefore = acquiredRule();
    const unread = storedFinds().filter((row) => !acquiredBefore(row));
    const withoutArchive = new Set<number>();
    await mapLimit(unread, FINDS_AT_ONCE, async (row) => {
      const stored = parseJson(row.ownedCopiesJson);
      const ownedCopies = isImprovedCopies(stored) ? stored : [];
      // A copy without an archive never lists a find (`listBetterEditionFinds()`).
      for (const copy of ownedCopies)
        if (copy.path && !(await archiveDeleted(copy.path, storage))) return;
      withoutArchive.add(row.id);
    });
    const acquired = acquiredRule();
    const rows = storedFinds();
    const archivesOf = (row: (typeof rows)[number]) =>
      archivesNamed(row.ownedCopiesJson).map((file) =>
        JSON.stringify([row.connectionKey, file])
      );
    const isGone = ({ id }: { id: number }) =>
      withoutArchive.has(id) && !refreshed.has(id);
    const stillNamed = new Set(
      rows.filter((row) => !acquired(row) && !isGone(row)).flatMap(archivesOf)
    );
    const gone = rows
      .filter((row) =>
        acquired(row)
          ? !refreshed.has(row.id) &&
            !archivesOf(row).some((file) => stillNamed.has(file))
          : isGone(row)
      )
      .map((row) => row.id);
    for (const ids of batches(gone))
      getDb().delete(findsTable).where(inArray(findsTable.id, ids)).run();
    if (gone.length) invalidateBetterEditionFinds();
  } finally {
    sweepsUnderway.delete(refreshed);
  }
}

/**
 * Forget the copies that no longer exist, on any Kavita server: the memory's
 * records of archives the duplicate-library scan no longer holds.
 */
function forgetDeletedCopies(): void {
  const db = getDb();
  const scanned = scannedArchivePaths();
  const gone = db
    .selectDistinct({ archivePath: memoryTable.archivePath })
    .from(memoryTable)
    .all()
    .map((row) => row.archivePath)
    .filter((archivePath) => !scanned.has(archivePath));
  for (const paths of batches(gone))
    db.delete(memoryTable).where(inArray(memoryTable.archivePath, paths)).run();
}

/**
 * The module's share of the daily database maintenance, also run once at
 * startup: delete the finds that no list needs any more, and forget the
 * copies that no longer exist and the images of archives and galleries that no
 * search will ask about. It waits on library storage without blocking.
 */
export async function pruneBetterEditionSearch(): Promise<void> {
  const storage = storageLookup();
  await pruneFinds(storage);
  forgetDeletedCopies();
  await pruneStoredFingerprints((file) => archiveDeleted(file, storage));
}
