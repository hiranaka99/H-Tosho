import { and, eq, gt, inArray, isNotNull } from "drizzle-orm";
import { isStringArray, parseJson } from "../contracts/guards.js";
import { getDb, schema } from "../db/index.js";
import type { KavitaSeriesMetadataDto } from "../kavita/types.js";
import { kavitaConnectionKey } from "./kavitaState.js";
import { getKavitaConnection, onSettingChange } from "./settings.js";
import { invalidateSeriesCoverCache } from "./seriesCoverCache.js";
import {
  clearCachedSeriesMetadataForSignals,
  getCachedSeriesMetadataForSignals,
  setCachedSeriesMetadataForSignals,
  signalGenres,
  type CachedKavitaMetadata,
} from "./seriesMetadataCache.js";

/** Minimal client surface the cache needs — satisfied by KavitaClient. */
export interface MetadataSource {
  getSeriesMetadata(
    seriesId: number
  ): Promise<
    Pick<KavitaSeriesMetadataDto, "pencillers" | "inkers" | "writers"> &
      Partial<Pick<KavitaSeriesMetadataDto, "tags" | "genres" | "webLinks">>
  >;
}

/**
 * Searchable artists and tags, sourced from Kavita's own series metadata.
 *
 * Matched series carry provider artists in the local match row (and H-Tosho
 * pushes them into Kavita's penciller role), but unmatched entries have no
 * match row at all — their people live only in Kavita metadata. `/Series/all-v2`
 * does not embed metadata, so names are fetched per series, cached in memory
 * and saved per Kavita connection (`series_search_metadata`) so a restart does
 * not repeat the fan-out.
 */

/** How long a fetched (or definitively empty) result stays fresh, in memory and saved. */
const TTL_MS = 60 * 60 * 1000;
/** Parallel metadata requests while filling the cache. */
const CONCURRENCY = 8;
/** Parallel metadata requests while re-reading expired entries nobody is waiting on. */
const BACKGROUND_CONCURRENCY = 4;
/** Above any realistic library size, so one large listing never evicts its own entries mid-request. */
const MAX_CACHE_ENTRIES = 50_000;

export interface SeriesSearchMetadata {
  artists: string[];
  /** null means metadata could not be read; an empty array means no saved tags. */
  tags: string[] | null;
}

interface Entry extends SeriesSearchMetadata {
  at: number;
}

interface Flight {
  epoch: number;
  promise: Promise<SeriesSearchMetadata>;
}

/** A definitive answer to save once its library load finishes, unless the series was invalidated meanwhile. */
interface Save extends Entry {
  id: number;
  generation: number;
  /** Saved alongside so recommendation taste signals can start from the row. */
  genres: string[];
  webLinks: string | null;
}

const cache = new Map<number, Entry>();
/** Uncached reads in progress, so concurrent requests for the same series share one fetch. */
const inflight = new Map<number, Flight>();
/** Stale ids already being re-read in the background, so repeated polls never stack refreshes. */
const refreshing = new Set<number>();
/** Bumped on invalidation so a read that started before a metadata write cannot cache the old values. */
const generations = new Map<number, number>();
let connectionEpoch = 0;
onSettingChange("kavita-connection", () => {
  cache.clear();
  inflight.clear();
  connectionEpoch++;
});

/** Insert as most recently used, evicting the oldest entries past the cap. */
function setCacheEntry(id: number, entry: Entry): void {
  cache.delete(id);
  cache.set(id, entry);
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

const invalidationListeners = new Set<(seriesId: number) => void>();

/**
 * Hear of every `invalidateSeriesArtists` call, so a module that builds on
 * this metadata (recommendation taste signals) drops its copy too.
 */
export function onSeriesArtistsInvalidated(
  listener: (seriesId: number) => void
): void {
  invalidationListeners.add(listener);
}

/** Drop remembered and saved artists and tags after Kavita metadata is rewritten. */
export function invalidateSeriesArtists(seriesId: number): void {
  const table = schema.seriesSearchMetadata;
  getDb()
    .delete(table)
    .where(
      and(
        eq(table.connectionKey, currentConnectionKey()),
        eq(table.seriesId, seriesId)
      )
    )
    .run();
  cache.delete(seriesId);
  clearCachedSeriesMetadataForSignals(seriesId);
  inflight.delete(seriesId);
  generations.set(seriesId, (generations.get(seriesId) ?? 0) + 1);
  for (const listener of invalidationListeners) listener(seriesId);
  // Also drops the cached library listings that show the series.
  invalidateSeriesCoverCache(seriesId);
}

function summarizeSeriesMetadata(
  meta: CachedKavitaMetadata
): SeriesSearchMetadata {
  const artists = artistNames(meta);
  const seen = new Set<string>();
  const tags =
    meta.tags === undefined
      ? null
      : (meta.tags ?? []).flatMap((tag) => {
          const title = tag.title?.trim();
          if (!title || seen.has(title.toLowerCase())) return [];
          seen.add(title.toLowerCase());
          return [title];
        });
  return { artists, tags };
}

/** Roles treated as "artist" for search purposes, in display priority order. */
function artistNames(
  meta: Pick<KavitaSeriesMetadataDto, "pencillers" | "inkers" | "writers">
): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const person of [
    ...(meta.pencillers ?? []),
    ...(meta.inkers ?? []),
    ...(meta.writers ?? []),
  ]) {
    const name = person.name?.trim();
    if (!name) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(name);
  }
  return out;
}

function isNotFound(e: unknown): boolean {
  return e instanceof Error && e.message.includes("HTTP 404");
}

function currentConnectionKey(): string {
  return kavitaConnectionKey(getKavitaConnection().baseUrl);
}

/** SQLite's bound-variable limit is far above this; it keeps statements small. */
const ID_CHUNK = 400;

/** Saved answers for the given series on one connection, as memory entries read at their save time. */
function loadSaved(connectionKey: string, ids: number[]): Map<number, Entry> {
  const out = new Map<number, Entry>();
  const table = schema.seriesSearchMetadata;
  const db = getDb();
  for (let i = 0; i < ids.length; i += ID_CHUNK) {
    const rows = db
      .select()
      .from(table)
      .where(
        and(
          eq(table.connectionKey, connectionKey),
          inArray(table.seriesId, ids.slice(i, i + ID_CHUNK))
        )
      )
      .all();
    for (const row of rows) {
      // An unreadable or malformed row is treated as missing and overwritten
      // by the next read.
      const artists = parseStrings(row.artistsJson);
      const tags = row.tagsJson === null ? null : parseStrings(row.tagsJson);
      if (artists && tags !== undefined)
        out.set(row.seriesId, { artists, tags, at: row.readAt });
    }
  }
  return out;
}

/** One series' saved search metadata, complete enough to build a taste signal from. */
export interface SavedSignalMetadata {
  artists: string[];
  /** Tag titles, without genres. */
  tags: string[];
  genres: string[];
  webLinks: string | null;
  /** When it was read from Kavita (ms since the epoch). */
  readAt: number;
}

/**
 * Saved series search metadata for the current connection, for recommendation
 * taste signals. Only rows read from Kavita within the refresh window count,
 * so a Kavita edit reaches the signals as soon as it reaches the library.
 * Rows saved before genres were kept are left out, as are malformed ones, so
 * those series are read from Kavita instead.
 */
export function loadSavedSignalMetadata(
  seriesIds: number[]
): Map<number, SavedSignalMetadata> {
  const out = new Map<number, SavedSignalMetadata>();
  if (seriesIds.length === 0) return out;
  const table = schema.seriesSearchMetadata;
  const connectionKey = currentConnectionKey();
  const freshSince = Date.now() - TTL_MS;
  const db = getDb();
  for (let i = 0; i < seriesIds.length; i += ID_CHUNK) {
    const rows = db
      .select()
      .from(table)
      .where(
        and(
          eq(table.connectionKey, connectionKey),
          inArray(table.seriesId, seriesIds.slice(i, i + ID_CHUNK)),
          isNotNull(table.genresJson),
          gt(table.readAt, freshSince)
        )
      )
      .all();
    for (const row of rows) {
      const artists = parseJson(row.artistsJson);
      const tags = row.tagsJson === null ? [] : parseJson(row.tagsJson);
      const genres = parseJson(row.genresJson);
      if (
        isStringArray(artists) &&
        isStringArray(tags) &&
        isStringArray(genres)
      )
        out.set(row.seriesId, {
          artists,
          tags,
          genres,
          webLinks: row.webLinks,
          readAt: row.readAt,
        });
    }
  }
  return out;
}

/** A saved JSON list of names, or `undefined` when it is not one. */
function parseStrings(json: string): string[] | undefined {
  try {
    const value: unknown = JSON.parse(json);
    return Array.isArray(value) &&
      value.every((item) => typeof item === "string")
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Save one library load's definitive answers in a single transaction. Reads
 * that started before a connection change or a series invalidation are
 * dropped. A failed save only costs a Kavita read after the next restart.
 */
function persist(connectionKey: string, epoch: number, saves: Save[]): void {
  if (epoch !== connectionEpoch) return;
  const rows = saves.filter(
    (save) => save.generation === (generations.get(save.id) ?? 0)
  );
  if (rows.length === 0) return;
  const table = schema.seriesSearchMetadata;
  try {
    getDb().transaction((tx) => {
      for (const row of rows) {
        const values = {
          artistsJson: JSON.stringify(row.artists),
          tagsJson: row.tags === null ? null : JSON.stringify(row.tags),
          genresJson: JSON.stringify(row.genres),
          webLinks: row.webLinks,
          readAt: row.at,
        };
        tx.insert(table)
          .values({ connectionKey, seriesId: row.id, ...values })
          .onConflictDoUpdate({
            target: [table.connectionKey, table.seriesId],
            set: values,
          })
          .run();
      }
    });
  } catch (error) {
    console.warn("[h-tosho] could not save series search metadata:", error);
  }
}

/** Stage metadata read for recommendations under the same invalidation
 * rules and transaction as a library load. Never refresh a saved row's age
 * merely because a signal reused an in-memory result. */
export function beginSignalMetadataBatch(client: MetadataSource) {
  const epoch = connectionEpoch;
  const key = currentConnectionKey();
  const saves: Save[] = [];
  return {
    async read(id: number, preloaded: CachedKavitaMetadata | null) {
      const generation = generations.get(id) ?? 0;
      const meta: CachedKavitaMetadata =
        preloaded ?? (await client.getSeriesMetadata(id));
      if (
        epoch !== connectionEpoch ||
        generation !== (generations.get(id) ?? 0)
      )
        return null;
      const summary = summarizeSeriesMetadata(meta);
      const genres = signalGenres(meta);
      const webLinks = meta.webLinks ?? null;
      const at = Date.now();
      if (!preloaded) {
        setCachedSeriesMetadataForSignals(id, meta, at);
        setCacheEntry(id, { ...summary, at });
        saves.push({ ...summary, id, generation, at, genres, webLinks });
      }
      return {
        artists: summary.artists,
        tags: summary.tags ?? [],
        genres,
        webLinks,
        language: meta.language ?? null,
        readAt: at,
      };
    },
    persist: () => persist(key, epoch, saves),
  };
}

/**
 * Read one series' metadata, caching definitive answers in memory unless the
 * connection or series changed meanwhile, and adding them to `saves`. Never throws.
 */
async function readOne(
  client: MetadataSource,
  id: number,
  epoch: number,
  saves: Save[]
): Promise<SeriesSearchMetadata> {
  const generation = generations.get(id) ?? 0;
  const remember = (
    entry: SeriesSearchMetadata,
    rawMeta?: CachedKavitaMetadata
  ) => {
    if (
      epoch === connectionEpoch &&
      generation === (generations.get(id) ?? 0)
    ) {
      const now = Date.now();
      setCacheEntry(id, { ...entry, at: now });
      if (rawMeta) setCachedSeriesMetadataForSignals(id, rawMeta, now);
      saves.push({
        ...entry,
        at: now,
        id,
        generation,
        genres: signalGenres(rawMeta),
        webLinks: rawMeta?.webLinks ?? null,
      });
    }
  };
  try {
    const meta = await client.getSeriesMetadata(id);
    const summary = summarizeSeriesMetadata(meta);
    remember(summary, meta);
    return summary;
  } catch (e) {
    if (isNotFound(e)) {
      // Kavita has no metadata row for this series: definitively no artists or tags.
      const empty = { artists: [], tags: [] };
      remember(empty);
      return empty;
    }
    // A transient failure stays uncached (or keeps its stale entry) so the next request retries.
    return { artists: [], tags: null };
  }
}

/** Run `task` over `items` with at most `concurrency` running at once. */
async function runPool<T>(
  items: readonly T[],
  concurrency: number,
  task: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  async function worker(): Promise<void> {
    while (next < items.length) await task(items[next++]);
  }
  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, () => worker())
  );
}

/**
 * Artists and tags for the given series from Kavita metadata, read from
 * memory, then the saved rows for the current Kavita connection, then Kavita.
 * Remembered and saved entries are served immediately; ones older than the
 * refresh window are re-read in the background (stale-while-revalidate), so
 * only series never seen before wait on Kavita, and concurrent requests for
 * the same uncached series share one fetch. The first-ever load of a large
 * library still takes a few seconds; restarts and later visits do not repeat
 * that fan-out. 404s (series without a metadata row) are saved as empty so
 * they are not re-fetched on every poll; other errors are not saved and retry
 * next time.
 */
export async function kavitaSeriesSearchMetadata(
  client: MetadataSource,
  seriesIds: number[]
): Promise<Map<number, SeriesSearchMetadata>> {
  const epoch = connectionEpoch;
  const connectionKey = currentConnectionKey();
  const out = new Map<number, SeriesSearchMetadata>();
  const stale: number[] = [];
  const unremembered: number[] = [];
  const joining: [number, Promise<SeriesSearchMetadata>][] = [];
  const pending: {
    id: number;
    flight: Flight;
    resolve: (value: SeriesSearchMetadata) => void;
  }[] = [];
  const now = Date.now();
  for (const id of new Set(seriesIds)) {
    const hit = cache.get(id);
    if (hit) {
      setCacheEntry(id, hit);
      out.set(id, { artists: hit.artists, tags: hit.tags });
      if (now - hit.at >= TTL_MS && !refreshing.has(id)) stale.push(id);
      continue;
    }
    const signalMeta = getCachedSeriesMetadataForSignals(id, TTL_MS);
    if (signalMeta) {
      const entry = { ...summarizeSeriesMetadata(signalMeta), at: now };
      setCacheEntry(id, entry);
      out.set(id, { artists: entry.artists, tags: entry.tags });
      continue;
    }
    unremembered.push(id);
  }
  const saved = unremembered.length
    ? loadSaved(connectionKey, unremembered)
    : new Map<number, Entry>();
  for (const id of unremembered) {
    const row = saved.get(id);
    if (row) {
      setCacheEntry(id, row);
      out.set(id, { artists: row.artists, tags: row.tags });
      if (now - row.at >= TTL_MS && !refreshing.has(id)) stale.push(id);
      continue;
    }
    const existing = inflight.get(id);
    if (existing && existing.epoch === epoch) {
      joining.push([id, existing.promise]);
      continue;
    }
    let resolve!: (value: SeriesSearchMetadata) => void;
    const flight: Flight = {
      epoch,
      promise: new Promise<SeriesSearchMetadata>((r) => {
        resolve = r;
      }),
    };
    inflight.set(id, flight);
    pending.push({ id, flight, resolve });
  }
  if (stale.length > 0) {
    for (const id of stale) refreshing.add(id);
    const refreshed: Save[] = [];
    // Gentler than a blocking fill: this competes with nothing the user waits on.
    void runPool(stale, BACKGROUND_CONCURRENCY, async (id) => {
      await readOne(client, id, epoch, refreshed);
    }).finally(() => {
      persist(connectionKey, epoch, refreshed);
      for (const id of stale) refreshing.delete(id);
    });
  }
  const filled: Save[] = [];
  await Promise.all([
    runPool(pending, CONCURRENCY, async ({ id, flight, resolve }) => {
      const result = await readOne(client, id, epoch, filled);
      if (inflight.get(id) === flight) inflight.delete(id);
      out.set(id, result);
      resolve(result);
    }),
    ...joining.map(async ([id, promise]) => {
      out.set(id, await promise);
    }),
  ]);
  persist(connectionKey, epoch, filled);
  return out;
}
