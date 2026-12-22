import { createHash } from "node:crypto";
import { and, eq, getTableColumns, inArray, sql } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { seriesRevision } from "../db/revisions.js";
import type { JobLogEntry, LogFn } from "../jobs/queue.js";
import { KavitaClient } from "../kavita/client.js";
import { mapLimit } from "../lib/http.js";
import {
  fetchProviderMetadata,
  fetchProviderMetadataBatch,
} from "../match/autoMatcher.js";
import {
  describeRateLimit,
  notify,
  NotificationFailure,
  providerName,
} from "../notify/dispatcher.js";
import type { SeriesMetadata } from "../providers/types.js";
import {
  diffMatchedMetadata,
  matchedMetadataProjection,
  type MatchUpdate,
  type MatchUpdateChange,
} from "../contracts/matchUpdates.js";
import type { FieldPolicy } from "../contracts/metadata.js";
import { getFieldPolicies } from "./fieldPolicies.js";
import { currentMatchConnection } from "./matchSuggestions.js";
import {
  titleInLanguage,
  type TitleLanguage,
} from "../contracts/titleLanguage.js";
import {
  getCredentialMap,
  getKavitaConnection,
  titleLanguageFor,
} from "./settings.js";
import { proposedTitle } from "./titleChoices.js";
import { parseStoredSeriesMetadata } from "../providers/storedMetadata.js";

/**
 * Scheduled refresh of matched series. Each series is re-read from exactly the
 * provider candidate it is matched to and compared with the metadata applied
 * last. Searching never happens here, so a new or better candidate is never an
 * alert. Results are review prompts only: nothing is written to Kavita.
 */

type MatchRow = typeof schema.matchUpdates.$inferSelect;
/** A stored refresh row without its provider metadata. */
type StoredUpdate = Omit<MatchRow, "latestJson">;
/** The title language of a stored row's library, or of a live series'. */
const rowTitleLanguage = (row: { libraryId: number | null }) =>
  titleLanguageFor(row.libraryId ?? undefined);
/** One provider state, with the title it proposes in the library's language. */
const fingerprint = (meta: SeriesMetadata, titleLanguage: TitleLanguage) =>
  createHash("sha256")
    .update(
      matchedMetadataProjection(
        titleLanguage === "keep"
          ? { ...meta, title: "", titleOptions: [] }
          : { ...meta, title: titleInLanguage(meta, titleLanguage) }
      )
    )
    .digest("hex");

const parseMetadata = (json: string | null | undefined) =>
  parseStoredSeriesMetadata(json, { requireProvider: true });

/**
 * `latest` with the covers last known for its entry when it came without the
 * list of volume covers: the list could not be read, or was left out for a
 * protected cover. A provider that lists them takes the series cover from the
 * list, so such a reading names another cover while nothing changed. Kept as it
 * came, it would count as a new provider state each time the list comes and
 * goes, bringing a dismissed update back and announcing it again.
 */
function withKnownCovers(
  latest: SeriesMetadata,
  known: () => (SeriesMetadata | null)[]
): SeriesMetadata {
  if (latest.volumeCovers !== undefined) return latest;
  const source = known().find((meta) => meta?.volumeCovers !== undefined);
  if (!source) return latest;
  const { coverUrl: _, ...rest } = latest;
  return {
    ...rest,
    ...(source.coverUrl === undefined ? {} : { coverUrl: source.coverUrl }),
    volumeCovers: source.volumeCovers,
  };
}

interface MatchedRow {
  seriesId: number;
  providerId: string;
  providerSeriesId: string;
  score: number | null;
  applied: SeriesMetadata;
}
/** Current exact matches, with the provider metadata last applied to each. */
/** A match whose series is still in a Kavita library, with that live series. */
type LiveMatch = MatchedRow & {
  series: {
    name: string;
    libraryId: number;
    libraryName: string;
    cover: string | null;
  };
};

function matchedSeries(ids?: number[]): Map<number, MatchedRow> {
  const table = schema.seriesMatches;
  const out = new Map<number, MatchedRow>();
  const ingest = (
    rows: {
      seriesId: number;
      status: string;
      providerId: string | null;
      providerSeriesId: string | null;
      matchScore: number | null;
      metadataJson: string | null;
    }[]
  ) => {
    for (const row of rows) {
      const applied = parseMetadata(row.metadataJson);
      if (
        row.status !== "matched" ||
        !row.providerId ||
        !row.providerSeriesId ||
        !applied
      )
        continue;
      // The stored metadata must describe this very candidate.
      if (
        applied.providerId !== row.providerId ||
        applied.providerSeriesId !== row.providerSeriesId
      )
        continue;
      out.set(row.seriesId, {
        seriesId: row.seriesId,
        providerId: row.providerId,
        providerSeriesId: row.providerSeriesId,
        score: row.matchScore,
        applied,
      });
    }
  };
  if (ids) {
    const unique = [...new Set(ids)];
    for (let i = 0; i < unique.length; i += 500) {
      ingest(
        getDb()
          .select({
            seriesId: table.kavitaSeriesId,
            status: table.status,
            providerId: table.providerId,
            providerSeriesId: table.providerSeriesId,
            matchScore: table.matchScore,
            metadataJson: table.metadataJson,
          })
          .from(table)
          .where(inArray(table.kavitaSeriesId, unique.slice(i, i + 500)))
          .all()
      );
    }
    return out;
  }
  ingest(
    getDb()
      .select({
        seriesId: table.kavitaSeriesId,
        status: table.status,
        providerId: table.providerId,
        providerSeriesId: table.providerSeriesId,
        matchScore: table.matchScore,
        metadataJson: table.metadataJson,
      })
      .from(table)
      .where(eq(table.status, "matched"))
      .all()
  );
  return out;
}

/** Pending changes for one stored refresh row, or none once the match moved on. */
function pendingChanges(
  row: Pick<MatchRow, "providerId" | "providerSeriesId" | "name" | "libraryId">,
  match: MatchedRow | undefined,
  latest: SeriesMetadata | null,
  lockedFields: FieldPolicy["lockedFields"]
): MatchUpdateChange[] {
  if (
    !match ||
    match.providerId !== row.providerId ||
    match.providerSeriesId !== row.providerSeriesId
  )
    return [];
  return latest
    ? diffMatchedMetadata(
        match.applied,
        latest,
        lockedFields,
        proposedTitle(match.applied, latest, row.name, rowTitleLanguage(row))
      )
    : [];
}

function toUpdate(
  row: StoredUpdate,
  diff: Pick<
    MemoizedDiff,
    "changes" | "candidateTitle" | "candidateCoverUrl" | "score"
  >
): MatchUpdate {
  return {
    seriesId: row.seriesId,
    name: row.name,
    libraryId: row.libraryId,
    libraryName: row.libraryName,
    cover: row.cover,
    providerId: row.providerId,
    providerSeriesId: row.providerSeriesId,
    candidateTitle: diff.candidateTitle ?? row.name,
    candidateCoverUrl: diff.candidateCoverUrl,
    score: diff.score,
    changes: diff.changes,
    detectedAt: row.detectedAt,
    checkedAt: row.checkedAt,
  };
}

interface CollectedMatchUpdate {
  item: MatchUpdate;
  latestHash: string;
  notifiedHash: string | null;
}

/** What a stored refresh row's diff was computed from, and the result. */
interface MemoizedDiff {
  key: string;
  changes: MatchUpdateChange[];
  candidateTitle: string | null;
  candidateCoverUrl: string | null;
  score: number | null;
}

/**
 * Diffs by series, valid while the stored provider state, the match and its
 * Field Policy, and the title language, are unchanged (each write to them moves `seriesRevision`). A hit skips parsing both metadata blobs
 * and the field-by-field comparison. Holds only series with a stored row.
 */
let memoizedDiffs = new Map<number, MemoizedDiff>();

const diffKey = (
  connectionKey: string,
  row: Pick<
    MatchRow,
    "seriesId" | "providerId" | "providerSeriesId" | "latestHash" | "libraryId"
  >
) =>
  JSON.stringify([
    connectionKey,
    row.providerId,
    row.providerSeriesId,
    row.latestHash,
    rowTitleLanguage(row),
    seriesRevision(row.seriesId),
  ]);

/** Recompute the diffs `memoizedDiffs` does not hold for these rows. */
function computeDiffs(
  connectionKey: string,
  rows: Pick<
    MatchRow,
    | "seriesId"
    | "providerId"
    | "providerSeriesId"
    | "latestHash"
    | "name"
    | "libraryId"
  >[]
): Map<number, MemoizedDiff> {
  const out = new Map<number, MemoizedDiff>();
  if (!rows.length) return out;
  const table = schema.matchUpdates;
  const seriesIds = rows.map((row) => row.seriesId);
  // Keys are taken before reading, so a write in between only causes a later miss.
  const keys = new Map(
    rows.map((row) => [row.seriesId, diffKey(connectionKey, row)])
  );
  const latestJson = new Map<number, string>();
  for (let i = 0; i < seriesIds.length; i += 500) {
    for (const row of getDb()
      .select({ seriesId: table.seriesId, latestJson: table.latestJson })
      .from(table)
      .where(
        and(
          eq(table.connectionKey, connectionKey),
          inArray(table.seriesId, seriesIds.slice(i, i + 500))
        )
      )
      .all())
      latestJson.set(row.seriesId, row.latestJson);
  }
  const matches = matchedSeries(seriesIds);
  const policies = getFieldPolicies(seriesIds);
  for (const row of rows) {
    const match = matches.get(row.seriesId);
    const latest = parseMetadata(latestJson.get(row.seriesId));
    out.set(row.seriesId, {
      key: keys.get(row.seriesId) ?? "",
      changes: pendingChanges(
        row,
        match,
        latest,
        policies.get(row.seriesId)?.lockedFields ?? []
      ),
      candidateTitle: latest
        ? titleInLanguage(latest, rowTitleLanguage(row))
        : null,
      candidateCoverUrl: latest?.coverUrl ?? null,
      score: match?.score ?? null,
    });
  }
  return out;
}

function collectMatchUpdates(
  connectionKey = currentMatchConnection()
): CollectedMatchUpdate[] {
  const db = getDb(),
    table = schema.matchUpdates;
  // Everything but the provider metadata blob, which only a miss needs.
  const { latestJson: _, ...summary } = getTableColumns(table);
  const rows: StoredUpdate[] = db
    .select(summary)
    .from(table)
    .where(eq(table.connectionKey, connectionKey))
    .all();
  const misses = rows.filter(
    (row) =>
      memoizedDiffs.get(row.seriesId)?.key !== diffKey(connectionKey, row)
  );
  const computed = computeDiffs(connectionKey, misses);
  const diffs = new Map<number, MemoizedDiff>();
  for (const row of rows) {
    const diff = computed.get(row.seriesId) ?? memoizedDiffs.get(row.seriesId);
    if (diff) diffs.set(row.seriesId, diff);
  }
  memoizedDiffs = diffs;
  if (!rows.length) return [];
  const resolved: number[] = [];
  const collected: CollectedMatchUpdate[] = [];
  for (const row of rows) {
    const diff = diffs.get(row.seriesId);
    if (!diff?.changes.length) {
      resolved.push(row.seriesId);
      continue;
    }
    if (row.dismissedHash === row.latestHash) continue;
    collected.push({
      item: toUpdate(row, diff),
      latestHash: row.latestHash,
      notifiedHash: row.notifiedHash,
    });
  }
  if (resolved.length) {
    for (let i = 0; i < resolved.length; i += 500) {
      db.delete(table)
        .where(
          and(
            eq(table.connectionKey, connectionKey),
            inArray(table.seriesId, resolved.slice(i, i + 500))
          )
        )
        .run();
    }
  }
  return collected.toSorted(
    (a, b) =>
      b.item.detectedAt.localeCompare(a.item.detectedAt) ||
      a.item.name.localeCompare(b.item.name)
  );
}

/** Updates waiting for review. Applying, unmatching, rematching or protecting fields resolves them immediately. */
export function listMatchUpdates(): MatchUpdate[] {
  return collectMatchUpdates().map((entry) => entry.item);
}

/** Hide this provider state; a later provider change surfaces again. */
export function dismissMatchUpdate(
  seriesId: number,
  dismissed: boolean
): boolean {
  const table = schema.matchUpdates,
    where = and(
      eq(table.connectionKey, currentMatchConnection()),
      eq(table.seriesId, seriesId)
    );
  const row = getDb()
    .select({ latestHash: table.latestHash })
    .from(table)
    .where(where)
    .get();
  if (!row) return false;
  getDb()
    .update(table)
    .set({ dismissedHash: dismissed ? row.latestHash : null })
    .where(where)
    .run();
  return true;
}

export interface MatchRefreshResult {
  [key: string]: number;
  processed: number;
  updates: number;
  unchanged: number;
  failed: number;
  skipped: number;
}

export async function refreshMatchedSeries(options: {
  checkCancelled: () => void;
  progress: (current: number, total: number) => void;
  log: LogFn;
  /** Writes one chunk's log lines together, in order; defaults to `log` per line. */
  logBatch?: (entries: readonly JobLogEntry[]) => void;
  signal?: AbortSignal;
}): Promise<MatchRefreshResult> {
  const connection = getKavitaConnection(),
    connectionKey = currentMatchConnection();
  if (!connection.baseUrl || !connection.apiKey)
    throw new Error("Kavita is not configured");
  const client = new KavitaClient(connection.baseUrl, connection.apiKey),
    db = getDb();
  const check = () => {
    options.checkCancelled();
    if (currentMatchConnection() !== connectionKey)
      throw new Error(
        "Kavita connection changed during refresh. Refresh again."
      );
  };
  // Live Kavita series supply names/covers and keep removed series out of Home.
  const libraries = await client.getLibraries();
  check();
  const listings = await mapLimit(libraries, 4, async (library) => {
    check();
    return client.getSeries(library.id);
  });
  check();
  const live = new Map<number, LiveMatch["series"]>();
  for (const [index, library] of libraries.entries())
    for (const series of listings[index])
      live.set(series.id, {
        name: series.name,
        libraryId: library.id,
        libraryName: library.name,
        cover: series.cover ?? null,
      });
  const matches = [...matchedSeries().values()].flatMap((match) => {
    const series = live.get(match.seriesId);
    return series ? [{ ...match, series }] : [];
  });
  const table = schema.matchUpdates;
  const matchIds = new Set(matches.map((match) => match.seriesId));
  const gone = db
    .select({ seriesId: table.seriesId })
    .from(table)
    .where(eq(table.connectionKey, connectionKey))
    .all()
    .map((row) => row.seriesId)
    .filter((id) => !matchIds.has(id));
  for (let i = 0; i < gone.length; i += 500) {
    db.delete(table)
      .where(
        and(
          eq(table.connectionKey, connectionKey),
          inArray(table.seriesId, gone.slice(i, i + 500))
        )
      )
      .run();
  }

  const REFRESH_BATCH_SIZE = 50,
    MYANIMELIST_READ_CONCURRENCY = 3;
  const { credentials, enabledProviders } = getCredentialMap();
  const result: MatchRefreshResult = {
    processed: 0,
    updates: 0,
    unchanged: 0,
    failed: 0,
    skipped: 0,
  };
  options.progress(0, matches.length);
  const logChunk =
    options.logBatch ??
    ((entries: readonly JobLogEntry[]) => {
      for (const { level, message } of entries) options.log(level, message);
    });
  /** Count a finished chunk; progress is written once per chunk. */
  const chunkDone = (size: number) =>
    options.progress((result.processed += size), matches.length);
  const initialPolicies = getFieldPolicies(
    matches.map((match) => match.seriesId)
  );
  const byProvider = new Map<string, LiveMatch[]>();
  for (const match of matches) {
    check();
    if (!enabledProviders.includes(match.providerId)) {
      result.skipped++;
      continue;
    }
    let group = byProvider.get(match.providerId);
    if (!group) {
      group = [];
      byProvider.set(match.providerId, group);
    }
    group.push(match);
  }
  if (result.skipped) chunkDone(result.skipped);
  /** One provider's matches, in chunks; providers are independent and run at once. */
  const refreshProvider = async (providerId: string, group: LiveMatch[]) => {
    for (let i = 0; i < group.length; i += REFRESH_BATCH_SIZE) {
      check();
      const chunk = group.slice(i, i + REFRESH_BATCH_SIZE);
      const chunkIds = chunk.map((match) => match.seriesId);
      const uniqueIds = [
        ...new Set(chunk.map((match) => match.providerSeriesId)),
      ];
      const matchesByProviderId = new Map<string, LiveMatch[]>();
      for (const match of chunk) {
        let list = matchesByProviderId.get(match.providerSeriesId);
        if (!list) {
          list = [];
          matchesByProviderId.set(match.providerSeriesId, list);
        }
        list.push(match);
      }
      const skipVolumeCovers = new Set<string>();
      for (const [providerSeriesId, items] of matchesByProviderId) {
        if (
          items.every((m) =>
            initialPolicies.get(m.seriesId)?.lockedFields.includes("cover")
          )
        ) {
          skipVolumeCovers.add(providerSeriesId);
        }
      }

      let batch: Map<string, SeriesMetadata> | null = null;
      let chunkFailed = false;
      try {
        batch = await fetchProviderMetadataBatch(
          providerId,
          uniqueIds,
          credentials,
          options.signal,
          { skipVolumeCovers, bypassCache: true }
        );
      } catch (error) {
        check();
        const msg = error instanceof Error ? error.message : String(error);
        if (chunk.length > 1 && /\b400\b/.test(msg)) {
          batch = null;
        } else {
          chunkFailed = true;
          result.failed += chunk.length;
          logChunk(
            chunk.map((match) => ({
              level: "warn",
              message: `${match.series.name}: could not read ${providerName(match.providerId)} entry ${match.providerSeriesId}: ${msg}`,
            }))
          );
          chunkDone(chunk.length);
        }
      }
      if (chunkFailed) continue;

      // Entries the batch read did not return are read one by one; MyAnimeList
      // has no batch read, so it reads a few at once.
      const fallback = new Map<string, SeriesMetadata | Error>();
      await mapLimit(
        uniqueIds.filter((id) => !batch?.get(id)),
        providerId === "myanimelist" ? MYANIMELIST_READ_CONCURRENCY : 1,
        async (providerSeriesId) => {
          check();
          try {
            fallback.set(
              providerSeriesId,
              await fetchProviderMetadata(
                providerId,
                providerSeriesId,
                credentials,
                options.signal,
                { bypassCache: true }
              )
            );
          } catch (error) {
            check();
            fallback.set(
              providerSeriesId,
              error instanceof Error ? error : new Error(String(error))
            );
          }
        }
      );
      check();

      const latestBySeriesId = new Map<number, SeriesMetadata>();
      const failedInChunk = new Set<number>();
      const chunkLogs: JobLogEntry[] = [];
      for (const match of chunk) {
        const latest =
          batch?.get(match.providerSeriesId) ??
          fallback.get(match.providerSeriesId);
        if (!latest) continue;
        if (!(latest instanceof Error)) {
          latestBySeriesId.set(match.seriesId, latest);
          continue;
        }
        failedInChunk.add(match.seriesId);
        result.failed++;
        chunkLogs.push({
          level: "warn",
          message: `${match.series.name}: could not read ${providerName(match.providerId)} entry ${match.providerSeriesId}: ${latest.message}`,
        });
      }

      // Re-read the chunk's matches, policies and stored rows once before
      // committing diffs: an update dismissed while the provider was being
      // read stays dismissed.
      const currentMatches = matchedSeries(chunkIds);
      const currentPolicies = getFieldPolicies(chunkIds);
      // Only MangaDex derives the series cover from a volume list. If the
      // list was unavailable, recover just the previous covers in SQLite.
      const missingCovers =
        providerId === "mangadex"
          ? [...latestBySeriesId]
              .filter(([, latest]) => latest.volumeCovers === undefined)
              .map(([id]) => id)
          : [];
      const coversJson = missingCovers.length
        ? sql<string | null>`case when ${inArray(table.seriesId, missingCovers)}
            then case when json_valid(${table.latestJson}) then json_object(
              'providerId', json_extract(${table.latestJson}, '$.providerId'),
              'coverUrl', json_extract(${table.latestJson}, '$.coverUrl'),
              'volumeCovers', json_extract(${table.latestJson}, '$.volumeCovers')
            ) end end`
        : sql<null>`null`;
      const stored = new Map(
        db
          .select({
            seriesId: table.seriesId,
            providerId: table.providerId,
            providerSeriesId: table.providerSeriesId,
            latestHash: table.latestHash,
            coversJson,
            detectedAt: table.detectedAt,
            dismissedHash: table.dismissedHash,
            notifiedHash: table.notifiedHash,
          })
          .from(table)
          .where(
            and(
              eq(table.connectionKey, connectionKey),
              inArray(table.seriesId, chunkIds)
            )
          )
          .all()
          .map((row) => [row.seriesId, row])
      );
      const updatedDiffs = new Map<number, MemoizedDiff>();
      db.transaction((tx) => {
        for (const match of chunk) {
          if (failedInChunk.has(match.seriesId)) continue;
          const read = latestBySeriesId.get(match.seriesId);
          if (!read) continue;
          const { series } = match;
          const where = and(
            eq(table.connectionKey, connectionKey),
            eq(table.seriesId, match.seriesId)
          );
          const current = currentMatches.get(match.seriesId);
          const lockedFields =
            currentPolicies.get(match.seriesId)?.lockedFields ?? [];
          const previous = stored.get(match.seriesId);
          const sameEntry =
            previous?.providerId === match.providerId &&
            previous.providerSeriesId === match.providerSeriesId;
          const matched =
            current?.providerId === match.providerId &&
            current.providerSeriesId === match.providerSeriesId;
          const latest =
            matched && providerId === "mangadex"
              ? withKnownCovers(read, () => [
                  sameEntry ? parseMetadata(previous.coversJson) : null,
                  current.applied,
                ])
              : read;
          if (latest !== read && !skipVolumeCovers.has(match.providerSeriesId))
            chunkLogs.push({
              level: "warn",
              message: `${series.name}: could not read the volume covers of ${providerName(match.providerId)} entry ${match.providerSeriesId}; this check kept the covers seen last`,
            });
          const titleLanguage = rowTitleLanguage(series);
          const changes = matched
            ? diffMatchedMetadata(
                current.applied,
                latest,
                lockedFields,
                proposedTitle(
                  current.applied,
                  latest,
                  series.name,
                  titleLanguage
                )
              )
            : [];
          if (!changes.length) {
            tx.delete(table).where(where).run();
            result.unchanged++;
          } else {
            const latestHash = fingerprint(latest, titleLanguage),
              now = new Date().toISOString();
            const sameState = sameEntry && previous.latestHash === latestHash;
            const value = {
              connectionKey,
              seriesId: match.seriesId,
              providerId: match.providerId,
              providerSeriesId: match.providerSeriesId,
              name: series.name,
              libraryId: series.libraryId,
              libraryName: series.libraryName,
              cover: series.cover,
              latestHash,
              latestJson: JSON.stringify(latest),
              checkedAt: now,
              detectedAt: sameState ? previous.detectedAt : now,
              dismissedHash: sameState ? previous.dismissedHash : null,
              notifiedHash: sameState ? previous.notifiedHash : null,
            };
            tx.insert(table)
              .values(value)
              .onConflictDoUpdate({
                target: [table.connectionKey, table.seriesId],
                set: value,
              })
              .run();
            // The notification pass needs this same diff. Publish it only
            // after commit so a rollback cannot leave a valid-looking hit.
            updatedDiffs.set(match.seriesId, {
              key: diffKey(connectionKey, value),
              changes,
              candidateTitle: titleInLanguage(latest, titleLanguage),
              candidateCoverUrl: latest.coverUrl ?? null,
              score: current?.score ?? null,
            });
            result.updates++;
            chunkLogs.push({
              level: "info",
              message: `${series.name}: ${changes.map((change) => change.summary).join(" · ")}`,
            });
          }
        }
      });
      for (const [id, diff] of updatedDiffs) memoizedDiffs.set(id, diff);
      logChunk(chunkLogs);
      chunkDone(chunk.length);
    }
  };
  const settled = await Promise.allSettled(
    [...byProvider].map(([providerId, group]) =>
      refreshProvider(providerId, group)
    )
  );
  // Every provider settles before a failure surfaces, so none writes after the Task ends.
  for (const outcome of settled)
    if (outcome.status === "rejected") throw outcome.reason;
  options.log(
    result.failed ? "warn" : "success",
    `Checked ${result.processed} matched series; ${result.updates} have provider updates${result.failed ? `; ${result.failed} could not be read` : ""}${result.skipped ? `; ${result.skipped} skipped (provider disabled)` : ""}.`
  );
  if (
    matches.length > 0 &&
    result.failed === matches.length - result.skipped &&
    result.failed > 0
  )
    throw new Error(
      "Providers could not be read. Check provider settings and retry."
    );
  await notifyNewUpdates(connectionKey, options.log, options.signal);
  return result;
}

/** One Discord message per refresh, only for provider states not announced before. */
async function notifyNewUpdates(
  connectionKey: string,
  log: LogFn,
  signal?: AbortSignal
): Promise<void> {
  const table = schema.matchUpdates,
    db = getDb();
  const fresh = collectMatchUpdates(connectionKey)
    .filter((entry) => entry.notifiedHash !== entry.latestHash)
    .map((entry) => entry.item);
  if (!fresh.length) return;
  const freshIds = fresh.map((item) => item.seriesId);
  const markNotified = () => {
    for (let i = 0; i < freshIds.length; i += 500) {
      db.update(table)
        .set({ notifiedHash: sql`${table.latestHash}` })
        .where(
          and(
            eq(table.connectionKey, connectionKey),
            inArray(table.seriesId, freshIds.slice(i, i + 500))
          )
        )
        .run();
    }
  };
  try {
    const outcome = await notify(
      {
        title:
          fresh.length === 1
            ? "Provider update for a matched series"
            : `Provider updates for ${fresh.length} matched series`,
        success: true,
        description: "Review them on Home before applying anything.",
        fields: fresh.slice(0, 10).map((item) => ({
          name: item.name.slice(0, 200),
          value: item.changes.map((change) => change.summary).join("\n"),
        })),
      },
      {
        signal,
        onRateLimit: (waitMs) => log("info", describeRateLimit(waitMs)),
      }
    );
    // Disabled delivery still counts as announced: enabling Discord later never replays a backlog.
    markNotified();
    if (outcome.status === "delivered")
      log(
        "success",
        `Discord notification sent for ${fresh.length} provider update${fresh.length === 1 ? "" : "s"}`
      );
  } catch (error) {
    markNotified();
    // Cancelling the Task ended the wait for Discord.
    if (signal?.aborted && !(error instanceof NotificationFailure)) throw error;
    log(
      "warn",
      `Discord notification for provider updates failed: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}
