import {
  archiveMutations,
  archiveResourceAsync,
  libraryMutations,
} from "../lib/mutations.js";
import { protectedMerge } from "../merge/index.js";
import {
  withMetadataHistory,
  type MetadataJournal,
} from "../services/metadataHistory.js";
import { executeTaskUndo } from "../services/executeTaskUndo.js";
import { executeMetadataRestore } from "../services/metadataRestore.js";
import {
  parseJobCommand,
  searchesDoujinProviders,
  type JobPayloads,
  type JobExecutionState,
  type JobType,
} from "../contracts/jobs.js";
import { countOf, notListedReason } from "../contracts/counts.js";
import { totalBetterEditionProgress } from "../contracts/betterEditionSearchProgress.js";
import { upsertMatch } from "../services/matchRecords.js";
import {
  libraryBaseline,
  recordLibraryBaseline,
  scannedBeforeBaselines,
} from "../services/libraryBaselines.js";
import {
  rememberTargets,
  rememberLibraries,
  rememberAvailableLibraries,
  rememberSeriesLibrary,
  throwIfJobCancelled,
} from "./context.js";
import {
  rescanLibraryContainingDir,
  rescanAfterArchiveDeletion,
  rescanAndVerifyChapter,
  runKavitaLibraryScan,
} from "../kavita/libraryOperations.js";
import { eq, inArray } from "drizzle-orm";
import path from "node:path";
import { getDb, schema } from "../db/index.js";
import { KavitaClient } from "../kavita/client.js";
import {
  deletableArchives,
  deleteSeriesFiles,
  kavitaRecordsFile,
  planSeriesFilesDeletion,
  resolveSeriesDeletion,
} from "../services/seriesDeletion.js";
import { seriesOwnsFile } from "../services/seriesFiles.js";
import { invalidateDuplicateFolder } from "../services/galleryDuplicates.js";
import {
  DOUJIN_FEATURES_OFF,
  doujinFeaturesOn,
  getCredentialMap,
  getKavitaConnection,
  clearLibraryOverrides,
  getLibraryOverride,
  matchingLibrary,
  providerOrderFor,
  rememberKavitaInstallId,
} from "../services/settings.js";
import {
  autoMatch,
  fetchProviderMetadata,
  type CandidateMatch,
  type MatchOutcome,
} from "../match/autoMatcher.js";
import {
  applyResolvedSeriesMatch,
  applySeriesMatch,
  type ApplySeriesResult,
} from "../services/sync.js";
import {
  describeKeptProtected,
  PROTECTABLE_FIELDS,
  type ProtectedField,
} from "../contracts/metadata.js";
import { checkWatchedSearches } from "../services/watchedSearches.js";
import {
  runBetterEditionSearch,
  libraryScope,
  seriesScope,
} from "../services/betterEditionSearch.js";
import {
  currentMatchConnection,
  hasRejectedCandidate,
  pendingMatchSuggestionSeriesIds,
  saveMatchSuggestion,
  scanMatchSuggestions,
} from "../services/matchSuggestions.js";
import { kavitaEntries } from "../services/kavitaEntries.js";
import { refreshMatchedSeries } from "../services/matchRefresh.js";
import { runDownloadedMatchDiscovery } from "../services/downloadDiscovery.js";
import {
  notifyInBackground,
  formatPushedFields,
  providerName,
} from "../notify/dispatcher.js";
import { jobQueue, JobCancelled, type Job, type LogFn } from "./queue.js";
import {
  deleteArchive,
  editComicInfo,
  resolveExistingFileAsync,
} from "../lib/cbz.js";
import { mapLimit } from "../lib/http.js";
import { parseComicInfo } from "../downloader/comicinfo.js";
import type { KavitaSeries } from "../kavita/types.js";

type JobFor<T extends JobType> = Omit<Job, "type" | "payload"> & {
  type: T;
  payload: JobPayloads[T] & JobExecutionState;
};
type ExecutableJob = { [T in JobType]: JobFor<T> }[JobType];
type MatchingJobType =
  | "scan-new"
  | "match-unmatched"
  | "match-library"
  | "match-series"
  | "sync-series"
  | "clear-overrides";
type MatchingJob = Omit<Job, "type"> & { type: MatchingJobType };

interface MatchResult {
  seriesId: number;
  title: string;
  matched: boolean;
  /** Not certain enough to apply: offered as a Match Suggestion instead. */
  suggested?: boolean;
  errors: string[];
  /** Fields the apply left untouched because they are protected or locked. */
  keptProtected?: ProtectedField[];
  coverUrl?: string;
}

/** The entry to apply: a certain candidate, or the match a series already has. */
type MatchToApply = Pick<
  CandidateMatch,
  "providerId" | "providerSeriesId" | "coverUrl"
> & { score: number | null };

/** A series a matching Task searches for. */
interface MatchTarget {
  id: number;
  name: string;
  libraryId: number;
  cover?: string;
  pages?: number;
  providerEntries?: KavitaSeries["providerEntries"];
}

const toTarget = ({
  id,
  name,
  libraryId,
  cover,
  pages,
  providerEntries,
}: KavitaSeries): MatchTarget => ({
  id,
  name,
  libraryId,
  cover,
  pages,
  providerEntries,
});

export interface JobResult {
  [key: string]:
    | number
    | string
    | string[]
    | boolean
    | undefined
    // A Task's own per-item entries, read back through that Task's guard.
    | readonly object[];
  pushed?: string[];
  coverUpdated?: boolean;
  volumeCoversUpdated?: number;
}

/**
 * Leave a series whose best candidate is not certain to the user. A match it
 * already has stays recorded.
 */
function suggestMatch(
  libraryName: string,
  series: MatchTarget,
  outcome: MatchOutcome,
  recorded: typeof schema.seriesMatches.$inferSelect | undefined,
  result: MatchResult,
  log?: LogFn
): void {
  if (recorded?.status === "matched") {
    result.errors.push("No certain match found, so the current one was kept");
    return;
  }
  saveMatchSuggestion(
    currentMatchConnection(),
    { ...series, libraryName },
    outcome
  );
  if (!recorded?.providerId)
    upsertMatch({
      kavitaSeriesId: series.id,
      status: "unmatched",
      providerId: null,
      providerSeriesId: null,
      matchScore: outcome.best?.score ?? null,
      metadataJson: null,
      errorMessage: null,
    });
  if (!pendingMatchSuggestionSeriesIds([series.id]).has(series.id)) {
    result.errors.push("No match found");
    return;
  }
  result.suggested = true;
  log?.(
    "info",
    `${series.name}: no certain match, so its candidates wait for review on Home`
  );
}

async function matchAndApply(
  client: KavitaClient,
  series: MatchTarget,
  force: boolean,
  log?: LogFn,
  signal?: AbortSignal,
  jobId?: number
): Promise<MatchResult> {
  const base: MatchResult = {
    seriesId: series.id,
    title: series.name,
    matched: false,
    errors: [],
  };
  const { credentials, enabledProviders } = getCredentialMap();
  const order = providerOrderFor(series.libraryId, enabledProviders);

  if (order.length === 0) {
    base.errors.push("No providers enabled/configured");
    upsertMatch({
      kavitaSeriesId: series.id,
      status: "unmatched",
      providerId: null,
      providerSeriesId: null,
      matchScore: null,
      metadataJson: null,
      errorMessage: base.errors.join("; "),
    });
    return base;
  }

  const recorded = getDb()
    .select()
    .from(schema.seriesMatches)
    .where(eq(schema.seriesMatches.kavitaSeriesId, series.id))
    .get();
  let best: MatchToApply;
  let retryRecordedMatch = false;
  if (
    force &&
    recorded?.providerId &&
    recorded.providerSeriesId &&
    order.includes(recorded.providerId)
  ) {
    // A sync updates a series from the match it has. Nothing is chosen anew.
    retryRecordedMatch =
      recorded.status === "failed" && recorded.metadataJson !== null;
    best = {
      providerId: recorded.providerId,
      providerSeriesId: recorded.providerSeriesId,
      score: recorded.matchScore,
    };
  } else {
    const sourceLibrary = (await client.getLibraries()).find(
      (l) => l.id === series.libraryId
    );
    const library = matchingLibrary(sourceLibrary);
    const outcome = await autoMatch(series, {
      providerOrder: order,
      type: library.type,
      knownEntries: kavitaEntries(series),
      credentials,
      enabledProviders,
      signal,
    });
    if (matchingLibrary(sourceLibrary).type !== library.type) {
      base.errors.push(
        "Library content type changed during search. Try again."
      );
      return base;
    }
    const skippedNote = Object.entries(outcome.skippedProviders)
      .map(([id, reason]) => `${providerName(id)} (${reason})`)
      .join(", ");
    log?.(
      "info",
      `${series.name}: ${outcome.candidates.length} candidate(s) across [${outcome.searchedProviders.join(", ")}]${skippedNote ? `; skipped ${skippedNote}` : ""}`
    );
    if (
      !outcome.certain ||
      !outcome.best ||
      // However well it fits, a work the user turned down is not applied.
      hasRejectedCandidate(series.id, [outcome.best, ...outcome.sameWork])
    ) {
      suggestMatch(library.name, series, outcome, recorded, base, log);
      return base;
    }
    best = outcome.best;
  }

  base.matched = true;
  try {
    const meta = await fetchProviderMetadata(
      best.providerId,
      best.providerSeriesId,
      credentials,
      signal
    );
    // The cover URL is applied inside applyToKavita: it prefers a Kavita-side
    // fetch (upload-by-url) and falls back to a local download + base64 apply.
    const result = await applyResolvedSeriesMatch(
      client,
      {
        seriesId: series.id,
        providerId: best.providerId,
        providerSeriesId: best.providerSeriesId,
        score: best.score,
        confirm: false,
        retryRecordedMatch,
        signal,
        historyAction: force ? "updated" : "matched",
        jobId,
      },
      meta
    );
    for (const warning of result.warnings) log?.("warn", warning);
    for (const kept of describeKept(result))
      log?.("info", `${series.name}: ${kept}`);
    base.errors = result.errors;
    base.keptProtected = result.keptProtected;
    base.coverUrl = meta.coverUrl ?? best.coverUrl;

    // Notification failures must not flip an already-applied match to failed —
    // the metadata push succeeded by the time we get here. Delivery runs in
    // the background so a slow webhook never holds this job's library lock.
    const name = providerName(best.providerId);
    const confidence =
      best.score === null ? null : `${Math.round(best.score * 100)}%`;
    notifyInBackground(
      {
        title: result.errors.length
          ? `Sync failed — ${series.name}`
          : series.name,
        description: `${force ? "Re-synced" : "Matched"} to ${meta.url ? `[${name}](${meta.url})` : name}${confidence ? ` · ${confidence} confidence` : ""}`,
        fields: [
          ...(result.pushed.length
            ? [{ name: "Updated", value: formatPushedFields(result.pushed) }]
            : []),
          ...(result.errors.length
            ? [{ name: "Errors", value: result.errors.join("\n") }]
            : []),
        ],
        coverUrl: meta.coverUrl ?? best.coverUrl,
        success: result.errors.length === 0,
      },
      (e) =>
        log?.(
          "warn",
          `Notification failed for ${series.name}: ${e instanceof Error ? e.message : String(e)}`
        )
    );
    log?.(
      result.errors.length ? "warn" : "success",
      `${series.name} -> ${best.providerId}${confidence ? ` (${confidence})` : ""}`
    );
  } catch (e) {
    if (e instanceof JobCancelled) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    base.errors.push(msg);
    upsertMatch({
      kavitaSeriesId: series.id,
      status: "failed",
      providerId: best.providerId,
      providerSeriesId: best.providerSeriesId,
      matchScore: best.score,
      metadataJson: null,
      errorMessage: msg,
    });
    log?.("error", `${series.name}: ${msg}`);
  }
  return base;
}

/** Task log lines for what an apply left as it was. */
function describeKept({
  keptProtected,
  titleFilesKept,
}: ApplySeriesResult): string[] {
  const fields = describeKeptProtected(keptProtected);
  return [
    ...(fields ? [fields] : []),
    ...(titleFilesKept
      ? [
          `${countOf(titleFilesKept, "other .cbz file in the folder kept its title", "other .cbz files in the folder kept their titles")} ${notListedReason(titleFilesKept)}`,
        ]
      : []),
  ];
}

function connectedClientOrNull(): KavitaClient | null {
  const conn = getKavitaConnection();
  if (!conn.baseUrl || !conn.apiKey) return null;
  return new KavitaClient(conn.baseUrl, conn.apiKey);
}

/**
 * An install from before H-Tosho kept Kavita's installation ID may run
 * unattended until Kavita moves, so its regular scans ask for the ID too.
 */
async function learnKavitaInstallId(): Promise<void> {
  const { baseUrl, installId } = getKavitaConnection();
  if (installId) return;
  try {
    const info = await connectedClientOrNull()?.getServerInfo();
    rememberKavitaInstallId(baseUrl, info?.installId);
  } catch {
    // The scan itself does not need the ID; the next one asks again.
  }
}

/**
 * apply-series job: push one user-selected candidate onto a single series.
 * applySeriesMatch owns the flow and the match-row update; this wrapper adds
 * history and the job summary. Hard failures (missing folder,
 * provider down, rejected title) fail the job with that message — the match
 * row is left as-is, mirroring the old synchronous route's behavior.
 */
async function runApplySeries(
  client: KavitaClient,
  job: JobFor<"apply-series">,
  log: LogFn,
  signal?: AbortSignal
): Promise<JobResult> {
  const p = job.payload;
  const seriesId = p.seriesId;
  let result: ApplySeriesResult;
  try {
    result = await applySeriesMatch(client, {
      seriesId,
      jobId: job.id,
      providerId: p.providerId,
      providerSeriesId: p.providerSeriesId,
      selectedTitle: p.selectedTitle,
      excludedFields: p.excludedFields,
      cover: p.cover,
      score: p.score ?? null,
      isCancelled: () => jobQueue.isCancelRequested(job.id),
      signal,
      onSeriesResolved: (series) => rememberSeriesLibrary(job, client, series),
    });
  } catch (e) {
    if (e instanceof JobCancelled) throw e;
    const msg = e instanceof Error ? e.message : String(e);
    log("error", `Apply failed for series ${seriesId}: ${msg}`);
    throw new Error(msg, { cause: e });
  }
  const ok = result.errors.length === 0;
  for (const warning of result.warnings) log("warn", warning);
  for (const kept of describeKept(result)) log("info", kept);
  log(
    ok && result.warnings.length === 0 ? "success" : "warn",
    `${result.name} -> ${p.providerId}${ok ? "" : ` — ${result.errors.join("; ")}`}`
  );
  const summary: JobResult = {
    processed: 1,
    matched: ok ? 1 : 0,
    failed: ok ? 0 : 1,
    pushed: result.pushed,
    coverUpdated: result.coverUpdated,
    volumeCoversUpdated: result.volumeCoversUpdated,
  };
  if (result.warnings.length > 0) summary.warnings = result.warnings.length;
  if (result.keptProtected.length > 0)
    summary.keptProtected = result.keptProtected;
  if (result.titleFilesUpdated > 0)
    summary.titleFilesUpdated = result.titleFilesUpdated;
  if (result.titleFilesVerified > 0)
    summary.titleFilesVerified = result.titleFilesVerified;
  return summary;
}

/** Concurrent series matched inside one match/sync job. Targets are independent (separate Kavita rows and provider lookups), so a few can run at once; the cap keeps provider rate limits (MAL) and Discord webhook bursts comfortable. */
const MATCH_CONCURRENCY = 3;

/** Run a queued job. Returns a small summary stored on the job row. */
export function runJob(
  job: Job,
  log: LogFn,
  signal?: AbortSignal
): Promise<JobResult> {
  if (
    job.type === "check-watched-searches" ||
    job.type === "scan-matchable" ||
    job.type === "refresh-matched" ||
    job.type === "clear-overrides" ||
    job.type === "find-better-editions"
  )
    return executeJob(job, log, signal);
  if (job.type === "merge-series")
    return protectedMerge.executeMergeJob(job, log, signal);
  // Broad scans, merges, series deletes and path-only edits conflict with every series.
  const scoped = [
    "apply-series",
    "restore-metadata",
    "sync-series",
    "match-series",
    "edit-comicinfo",
    "delete-archive",
  ].includes(job.type);
  const ids = [
    ...(job.payload.seriesId === undefined ? [] : [job.payload.seriesId]),
    ...(job.payload.seriesIds ?? []),
  ];
  return libraryMutations.run(
    scoped && ids.length ? ids.map((id) => `series:${id}`) : ["*"],
    () => {
      throwIfJobCancelled(job.id);
      return executeJob(job, log, signal);
    },
    signal
  );
}

async function executeJob(
  job: Job,
  log: LogFn,
  signal?: AbortSignal
): Promise<JobResult> {
  if (searchesDoujinProviders(job.type) && !doujinFeaturesOn())
    throw new Error(DOUJIN_FEATURES_OFF);
  const command = parseJobCommand(job.type, job.payload);
  // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- parseJobCommand validated `command`, and the execution state in `job.payload` was checked by readJobPayload when the row was read; TypeScript cannot relate `type` to `payload` across the union (TS#30581)
  const typed = {
    ...job,
    type: command.type,
    payload: { ...job.payload, ...command.payload },
  } as ExecutableJob;
  return executeTypedJob(typed, job, log, signal);
}

// oxlint-disable-next-line typescript/consistent-return -- every case of the exhaustive switch returns
async function executeTypedJob(
  typed: ExecutableJob,
  job: Job,
  log: LogFn,
  signal?: AbortSignal
): Promise<JobResult> {
  switch (typed.type) {
    case "scan-downloaded":
      return runDownloadedMatchDiscovery(typed, log, signal);
    case "scan-matchable": {
      const result = await scanMatchSuggestions({
        signal,
        checkCancelled: () => throwIfJobCancelled(job.id),
        progress: (current, total) =>
          jobQueue.setProgress(job.id, current, total),
        log,
      });
      await learnKavitaInstallId();
      return result;
    }
    case "refresh-matched":
      return refreshMatchedSeries({
        signal,
        checkCancelled: () => throwIfJobCancelled(job.id),
        progress: (current, total) =>
          jobQueue.setProgress(job.id, current, total),
        log,
        logBatch: (entries) => jobQueue.logBatch(job.id, entries),
      });
    case "check-watched-searches":
      return runWatchedSearchJob(typed, log, signal);
    case "find-better-editions":
      return runBetterEditionSearchJob(typed, log, signal);
    case "edit-comicinfo": {
      const client = connectedClientOrNull();
      if (client) await requireOwnArchive(client, typed);
      return typed.payload.seriesId && client
        ? withMetadataHistory(
            client,
            typed.payload.seriesId,
            "comicinfo-edit",
            typed.payload.fields ?? {},
            (journal) => runEditComicInfoJob(typed, log, signal, journal),
            typed.id
          )
        : runEditComicInfoJob(typed, log, signal);
    }
    case "merge-series":
      // Dispatched before any series lock is taken: the merge takes its own
      // locks in two phases and would deadlock inside one held here.
      throw new Error("merge-series must not run inside series ownership");
    case "delete-series":
      return runDeleteSeriesJob(typed, log, signal);
    case "delete-archive":
      return runDeleteArchiveJob(typed, log, signal);
    case "undo-task": {
      const client = connectedClientOrNull();
      if (!client) throw new Error("Kavita is not configured");
      return executeTaskUndo(
        client,
        typed.id,
        typed.payload,
        log,
        () => throwIfJobCancelled(typed.id),
        (current, total) => jobQueue.setProgress(typed.id, current, total)
      );
    }
    case "restore-metadata": {
      const client = connectedClientOrNull();
      if (!client) throw new Error("Kavita is not configured");
      return executeMetadataRestore(client, typed.payload, typed.id, () => {
        if (signal?.aborted) throw new JobCancelled();
        throwIfJobCancelled(typed.id);
      });
    }
    case "apply-series": {
      const client = connectedClientOrNull();
      if (!client) throw new Error("Kavita is not configured");
      await learnKavitaInstallId();
      return runApplySeries(client, typed, log, signal);
    }
    case "scan-new":
    case "match-unmatched":
    case "match-library":
    case "match-series":
    case "sync-series":
    case "clear-overrides":
      return runMatchingJob(typed, log, signal);
  }
}

async function runMatchingJob(
  job: MatchingJob,
  log: LogFn,
  signal?: AbortSignal
): Promise<JobResult> {
  const client = connectedClientOrNull();
  if (!client) throw new Error("Kavita is not configured");

  const summary: Record<string, number> = {
    processed: 0,
    matched: 0,
    failed: 0,
  };
  const targets: MatchTarget[] = [];
  if (job.type !== "clear-overrides" && job.type !== "scan-new")
    await learnKavitaInstallId();

  const resolveIds = async (ids: number[]): Promise<MatchTarget[]> => {
    // Keep successful identities in the Task context even if a sibling fails.
    const resolved = await mapLimit(ids, 6, async (id) => {
      try {
        return {
          status: "fulfilled" as const,
          value: toTarget(await client.getSeriesById(id)),
        };
      } catch (reason) {
        return { status: "rejected" as const, reason };
      }
    });
    const found: MatchTarget[] = [];
    for (const result of resolved)
      if (result.status === "fulfilled") found.push(result.value);
    rememberTargets(job, found);
    await rememberAvailableLibraries(job, client);
    const failure = resolved.find((result) => result.status === "rejected");
    if (failure?.status === "rejected") throw failure.reason;
    return found;
  };

  switch (job.type) {
    case "scan-new": {
      const allLibs = await client.getLibraries();
      await learnKavitaInstallId();
      // An explicit libraryId (from the Libraries page) scopes the scan to one
      // library; the scheduled auto-scan enqueues without a payload and stays global.
      const libs =
        job.payload.libraryId !== undefined
          ? allLibs.filter((l) => l.id === job.payload.libraryId)
          : allLibs;
      rememberLibraries(job, libs);
      summary.libraries = libs.length;
      // Refresh Kavita's database first: folders only become series once
      // Kavita itself has scanned them.
      const scan = await runKavitaLibraryScan(client, libs, job.id, log);
      // Full-table scans used to drag every metadataJson blob out of
      // seriesMatches just to build id/status sets — project only the columns
      // actually used.
      const known = new Set(
        getDb()
          .select({ kavitaSeriesId: schema.seriesMatches.kavitaSeriesId })
          .from(schema.seriesMatches)
          .all()
          .map((r) => r.kavitaSeriesId)
      );
      const listings = await mapLimit(libs, 4, async (lib) => {
        if (jobQueue.isCancelRequested(job.id)) throw new JobCancelled();
        return { lib, series: await client.getSeries(lib.id) };
      });
      if (jobQueue.isCancelRequested(job.id)) throw new JobCancelled();
      const liveIds = new Set<number>();
      for (const { lib, series } of listings) {
        // Libraries with auto-matching disabled are skipped by the scan; their
        // series can still be matched manually via match-library / match-series.
        const autoMatchEnabled =
          getLibraryOverride(lib.id)?.autoMatch !== false;
        let baseline = libraryBaseline(lib.id);
        if (!baseline && scannedBeforeBaselines(series.map((s) => s.id))) {
          baseline = new Set();
          recordLibraryBaseline(lib.id, baseline);
        }
        if (!baseline) {
          baseline = new Set(series.map((s) => s.id));
          // Kavita may still be importing: a partial listing would make the
          // rest of the library look new to the next scan.
          if (scan === "completed") {
            recordLibraryBaseline(lib.id, baseline);
            log(
              "info",
              `First scan of "${lib.name}": its ${series.length} existing series are left unchanged. Only series added later are matched automatically`
            );
          } else
            log(
              "warn",
              `"${lib.name}" was left unchanged: Kavita's scan did not finish, so the next scan will record its existing series`
            );
        }
        for (const s of series) {
          liveIds.add(s.id);
          if (autoMatchEnabled && !known.has(s.id) && !baseline.has(s.id))
            targets.push(toTarget({ ...s, libraryId: lib.id }));
        }
      }
      // Prune local match rows whose Kavita series no longer exists (deleted in
      // Kavita, or re-imported under a new id after a folder rename/move). Stale
      // rows would otherwise keep counting toward the low-confidence badge even
      // though no library view can ever show them. Only safe on an unscoped
      // scan: every library was enumerated above, so anything missing is gone.
      if (job.payload.libraryId === undefined) {
        const orphans = [...known].filter((id) => !liveIds.has(id));
        if (orphans.length > 0) {
          getDb().transaction(() => {
            for (let i = 0; i < orphans.length; i += 500) {
              getDb()
                .delete(schema.seriesMatches)
                .where(
                  inArray(
                    schema.seriesMatches.kavitaSeriesId,
                    orphans.slice(i, i + 500)
                  )
                )
                .run();
            }
          });
          summary.pruned = orphans.length;
          log(
            "info",
            `Pruned ${orphans.length} match row(s) for series no longer present in Kavita`
          );
        }
      }
      break;
    }
    case "match-unmatched": {
      const allLibs = await client.getLibraries();
      // Same scoping as scan-new: explicit libraryId targets one library.
      const libs =
        job.payload.libraryId !== undefined
          ? allLibs.filter((l) => l.id === job.payload.libraryId)
          : allLibs;
      rememberLibraries(job, libs);
      const rows = getDb()
        .select({
          kavitaSeriesId: schema.seriesMatches.kavitaSeriesId,
          status: schema.seriesMatches.status,
        })
        .from(schema.seriesMatches)
        .all();
      const statusBySeries = new Map(
        rows.map((r) => [r.kavitaSeriesId, r.status])
      );
      const listings = await mapLimit(libs, 4, async (lib) => {
        if (jobQueue.isCancelRequested(job.id)) throw new JobCancelled();
        return { lib, series: await client.getSeries(lib.id) };
      });
      if (jobQueue.isCancelRequested(job.id)) throw new JobCancelled();
      for (const { lib, series } of listings) {
        for (const s of series) {
          // O(1) lookup instead of a per-series rows.find scan.
          if (statusBySeries.get(s.id) !== "matched")
            targets.push(toTarget({ ...s, libraryId: lib.id }));
        }
      }
      break;
    }
    case "match-library": {
      const libraryId = job.payload.libraryId;
      if (libraryId === undefined) throw new Error("libraryId required");
      await rememberAvailableLibraries(job, client);
      for (const s of await client.getSeries(libraryId))
        targets.push(toTarget({ ...s, libraryId }));
      break;
    }
    case "match-series": {
      const ids = job.payload.seriesIds?.length
        ? job.payload.seriesIds
        : job.payload.seriesId !== undefined
          ? [job.payload.seriesId]
          : [];
      if (!ids.length) throw new Error("seriesId or seriesIds required");
      targets.push(...(await resolveIds(ids)));
      break;
    }
    case "sync-series": {
      const ids = job.payload.seriesIds?.length ? job.payload.seriesIds : [];
      if (ids.length) {
        targets.push(...(await resolveIds(ids)));
      } else {
        const libraryId = job.payload.libraryId;
        if (libraryId === undefined)
          throw new Error("seriesIds or libraryId required");
        await rememberAvailableLibraries(job, client);
        const rows = getDb()
          .select({ kavitaSeriesId: schema.seriesMatches.kavitaSeriesId })
          .from(schema.seriesMatches)
          .where(eq(schema.seriesMatches.status, "matched"))
          .all();
        const matchedIds = new Set(rows.map((r) => r.kavitaSeriesId));
        for (const s of await client.getSeries(libraryId)) {
          if (matchedIds.has(s.id)) targets.push(toTarget({ ...s, libraryId }));
        }
      }
      break;
    }
    case "clear-overrides": {
      const libIds =
        job.payload.libraryId !== undefined ? [job.payload.libraryId] : [];
      await rememberAvailableLibraries(job, client);
      // Matching is on without an override, so this can turn it on: take the
      // fresh baseline that the switch would.
      for (const id of libIds)
        if (getLibraryOverride(id)?.autoMatch === false)
          recordLibraryBaseline(
            id,
            (await client.getSeries(id)).map((s) => s.id)
          );
      // Route through settings so its library-override cache is invalidated —
      // settings.ts is the module that caches reads of this table.
      clearLibraryOverrides(libIds);
      summary.cleared = libIds.length;
      return summary;
    }
  }

  rememberTargets(job, targets);
  log("info", `Processing ${targets.length} series`);

  const force = job.type === "sync-series";
  // Progress counts completions, so it stays monotonic even when series finish
  // out of order. A cancel request stops new work at the next slot; already-
  // running series run to completion (same checkpoint semantics as before).
  let done = 0;
  const kept = new Set<ProtectedField>();
  await mapLimit(targets, MATCH_CONCURRENCY, async (t) => {
    if (jobQueue.isCancelRequested(job.id)) throw new JobCancelled();
    const r = await matchAndApply(client, t, force, log, signal, job.id);
    summary.processed++;
    if (r.matched && r.errors.length === 0) summary.matched++;
    if (r.suggested) summary.suggested = (summary.suggested ?? 0) + 1;
    if (r.errors.length > 0) summary.failed++;
    for (const field of r.keptProtected ?? []) kept.add(field);
    done++;
    jobQueue.setProgress(job.id, done, targets.length);
  });

  if (!kept.size) return summary;
  return {
    ...summary,
    keptProtected: PROTECTABLE_FIELDS.filter((field) => kept.has(field)),
  };
}

async function runWatchedSearchJob(
  job: JobFor<"check-watched-searches">,
  log: LogFn,
  signal?: AbortSignal
): Promise<JobResult> {
  const r = await checkWatchedSearches(
    log,
    () => jobQueue.isCancelRequested(job.id),
    (current, total) => jobQueue.setProgress(job.id, current, total),
    job.payload,
    signal
  );
  return {
    processed: r.checked,
    matched: 0,
    failed: r.failed,
    notified: r.notified,
    newGalleries: r.newGalleries,
    notificationFailed: r.notificationFailed,
    notificationUnknown: r.notificationUnknown,
  };
}

async function runBetterEditionSearchJob(
  job: JobFor<"find-better-editions">,
  log: LogFn,
  signal?: AbortSignal
): Promise<JobResult> {
  const { libraryIds, seriesId } = job.payload;
  const summary = await runBetterEditionSearch({
    scope: libraryIds ? libraryScope(libraryIds) : seriesScope(seriesId),
    searchEverythingAgain: job.payload.searchEverythingAgain,
    log,
    checkCancelled: () => throwIfJobCancelled(job.id),
    signal,
    // Kept on the Task: its one progress pair cannot tell the lanes apart, and
    // a cancelled or failed Task has no result to say what it found.
    onProgress: (progress) => {
      const { current, total } = totalBetterEditionProgress(progress);
      jobQueue.setProgressWithDetail(job.id, current, total, progress);
    },
  });
  return { ...summary };
}

/**
 * An edit made for a series also renames that series in Kavita, so its archive
 * must be one Kavita records for it: the folder can hold other series' files.
 */
async function requireOwnArchive(
  client: KavitaClient,
  { payload: { seriesId, path: file } }: JobFor<"edit-comicinfo">
): Promise<void> {
  if (!seriesId || !file) return;
  const [series, libraries] = await Promise.all([
    client.getSeriesById(seriesId),
    client.getLibraries(),
  ]);
  if (!(await seriesOwnsFile(client, libraries, series, file)))
    throw new Error(
      `Kavita does not list ${file} under "${series.name}", so nothing was changed. Scan the library in Kavita, then open the file from its own series.`
    );
}

async function runEditComicInfoJob(
  job: JobFor<"edit-comicinfo">,
  log: LogFn,
  signal?: AbortSignal,
  journal?: MetadataJournal
): Promise<JobResult> {
  throwIfJobCancelled(job.id);
  const p = job.payload.path;
  if (!p) throw new Error("path required");
  const file = await resolveExistingFileAsync(p);
  if (!file) throw new Error(`File not found: ${p}`);
  throwIfJobCancelled(job.id);
  const editClient =
    job.payload.seriesId !== undefined ? connectedClientOrNull() : null;
  let originalSeries: KavitaSeries | undefined;
  if (editClient && job.payload.seriesId !== undefined) {
    try {
      originalSeries = await editClient.getSeriesById(job.payload.seriesId);
      await rememberSeriesLibrary(job, editClient, originalSeries);
    } catch {
      // History has already validated the target; this lookup supplies scan context.
    }
  }
  throwIfJobCancelled(job.id);
  await journal?.captureArchives([file]);
  const { previousSeriesName, xml } = await editComicInfo(
    file,
    job.payload,
    signal
  );
  log("info", `Wrote ComicInfo.xml into ${file}`);
  throwIfJobCancelled(job.id);
  const editedSeriesName = parseComicInfo(xml).fields.Series?.trim();
  const seriesNameChanged = Boolean(
    editedSeriesName && editedSeriesName !== previousSeriesName
  );
  const writtenNumber = parseComicInfo(xml).fields.Number?.trim() ?? "";
  if (job.payload.seriesId !== undefined) {
    const client = editClient;
    if (client) {
      const series =
        originalSeries ?? (await client.getSeriesById(job.payload.seriesId));
      rememberTargets(job, [series]);
      throwIfJobCancelled(job.id);
      if (seriesNameChanged && editedSeriesName) {
        await client.updateSeriesMetadata(series.id, {
          name: editedSeriesName,
        });
        log("info", `Updated Kavita series name to "${editedSeriesName}"`);
      }
      // A bare scan request is not enough: Kavita defers it by 10 minutes while
      // another scan is in flight, and a job that reports success while Kavita
      // still shows the old chapter number is how renumbered archives end up
      // merged into their neighbor's chapter.
      await rescanAndVerifyChapter(
        client,
        series.libraryId,
        series.id,
        file,
        writtenNumber || null,
        log,
        job.id
      );
    }
  } else {
    await rescanLibraryContainingDir(path.dirname(file), log, editedSeriesName);
  }
  throwIfJobCancelled(job.id);
  return { processed: 1, matched: 0, failed: 0 };
}

/** The series a delete Task names, with the folder it may delete from. */
async function resolveDeletion(
  job: JobFor<"delete-series"> | JobFor<"delete-archive">
) {
  const seriesId = job.payload.seriesId;
  if (seriesId == null) throw new Error("seriesId required");
  const client = connectedClientOrNull();
  if (!client) throw new Error("Kavita is not configured");
  let series: KavitaSeries;
  try {
    series = await client.getSeriesById(seriesId);
  } catch {
    throw new Error(`Kavita series ${seriesId} not found`);
  }
  rememberTargets(job, [series]);
  const libraries = await client.getLibraries({ fresh: true });
  const lib = libraries.find((l) => l.id === series.libraryId);
  rememberLibraries(job, libraries);
  if (!lib) throw new Error(`Kavita library ${series.libraryId} not found`);
  const folder = await resolveSeriesDeletion(libraries, series);
  if (folder.dir === null) throw new Error(folder.reason);
  return { client, series, lib, folder };
}

async function runDeleteSeriesJob(
  job: JobFor<"delete-series">,
  log: LogFn,
  signal?: AbortSignal
): Promise<JobResult> {
  const { client, series, lib, folder } = await resolveDeletion(job);
  const { dir } = folder;
  const deleted = await archiveMutations.run(
    [await archiveResourceAsync(dir)],
    async () => {
      // Read once the folder is held: it can have changed since the dialog
      // opened, and while this waited for a download into it.
      const plan = await planSeriesFilesDeletion(client, series.id, folder);
      throwIfJobCancelled(job.id);
      if (plan.reason !== null) throw new Error(plan.reason);
      const { own, sideFiles, unlisted, wholeFolder } = plan;
      const what = `${countOf(own, "file", "files")} of this series${
        sideFiles
          ? ` and ${countOf(sideFiles, "cover, metadata or system file", "cover, metadata and system files")}`
          : ""
      }`;
      log(
        "info",
        wholeFolder
          ? `Deleting ${dir} (${what})`
          : `Deleting ${what} from ${dir}. ${countOf(unlisted, "other file there stays", "other files there stay")} ${notListedReason(unlisted)}`
      );
      let folderGone: boolean;
      try {
        folderGone = await deleteSeriesFiles(dir, plan);
      } finally {
        // Even a failed removal can have deleted some archives.
        invalidateDuplicateFolder(dir);
      }
      log(
        "success",
        folderGone ? `Deleted ${dir}` : `Deleted ${what} from ${dir}`
      );
      return plan.files.length;
    },
    signal
  );
  try {
    await client.scanLibrary(lib.id);
    log(
      "info",
      `Requested Kavita rescan of "${lib.name}" so the series record is dropped`
    );
  } catch (e) {
    log(
      "warn",
      `Kavita rescan failed: ${e instanceof Error ? e.message : String(e)}`
    );
  }
  return { deleted };
}

/** Delete one archive of a series; its other files and its folder stay. */
async function runDeleteArchiveJob(
  job: JobFor<"delete-archive">,
  log: LogFn,
  signal?: AbortSignal
): Promise<JobResult> {
  const { client, series, lib, folder } = await resolveDeletion(job);
  // Only an archive of this series right now, never a path taken on trust.
  const { files, onlyFile } = await deletableArchives(
    client,
    series.id,
    folder
  );
  const file = files.find((entry) => entry.path === job.payload.path)?.path;
  if (!file)
    throw new Error(
      folder.files.includes(job.payload.path)
        ? "That file is not listed under this series. Scan the library, then choose the file again."
        : "That file is not one of this series' archives. It may already have been moved or deleted."
    );
  await archiveMutations.run(
    [await archiveResourceAsync(file)],
    async () => {
      throwIfJobCancelled(job.id);
      await deleteArchive(file);
      log("success", `Deleted ${file}`);
    },
    signal
  );
  const dropped = await rescanAfterArchiveDeletion(
    client,
    {
      library: lib,
      series,
      emptied: onlyFile,
      isDropped: async () =>
        !(await kavitaRecordsFile(client, series.id, file, folder.paths)),
    },
    log,
    job.id
  );
  return { deleted: 1, ...(dropped ? {} : { rescanPending: true }) };
}
