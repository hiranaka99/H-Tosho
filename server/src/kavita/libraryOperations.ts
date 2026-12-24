import {
  DEFAULT_SCAN_SETTLE_MS,
  waitForScan,
  type ScanOutcome,
} from "./scans.js";
import path from "node:path";
import { KavitaClient } from "./client.js";
import type { KavitaChapterDto, KavitaSeries } from "./types.js";
import { getKavitaConnection } from "../services/settings.js";
import { lastSegment, pathContains, realpathJs } from "../lib/paths.js";
import { createPathTranslator } from "./libraryPaths.js";
import { mapLimit, sleep } from "../lib/http.js";
import { type LogFn } from "../jobs/queue.js";
import { throwIfJobCancelled } from "../jobs/context.js";
async function safeRealpathAsync(targetPath: string): Promise<string> {
  try {
    return await realpathJs(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function normLocalPath(targetPath: string): string {
  const clean = path
    .resolve(targetPath)
    .replace(/\\/g, "/")
    .replace(/\/+$/, "");
  return process.platform === "win32" ? clean.toLowerCase() : clean;
}

/** A chapter's number as text. Kavita's DTOs are not validated, and older
 *  servers have sent it as a JSON number, so either form is accepted. */
function chapterNumberText(value: unknown): string {
  if (typeof value === "string") return value;
  return typeof value === "number" ? String(value) : "";
}

/** Best-effort Kavita refresh after a local ComicInfo edit. */

export async function rescanLibraryContainingDir(
  dir: string,
  log: LogFn,
  seriesName?: string
): Promise<void> {
  try {
    const conn = getKavitaConnection();
    if (!conn.baseUrl || !conn.apiKey) return;
    const client = new KavitaClient(conn.baseUrl, conn.apiKey);
    const libraries = await client.getLibraries();
    const realDir = await safeRealpathAsync(dir);
    const normDir = normLocalPath(dir);
    const folderNames = new Set(
      [dir, realDir].map((p) => lastSegment(p).toLowerCase())
    );
    const candidates = new Set<string>();
    // Walk both the literal path and its realpath: symlinked mount points resolve to one real path.
    for (const start of [dir, realDir]) {
      let d = start;
      for (let i = 0; i < 3; i++) {
        const seg = lastSegment(d);
        if (!seg) break;
        candidates.add(seg.toLowerCase());
        const parent = path.dirname(d);
        if (parent === d) break;
        d = parent;
      }
    }
    const paths = createPathTranslator();
    const mappedLocalRoots = await Promise.all(
      paths.hostRoots().map(safeRealpathAsync)
    );
    const inMappedRoot = mappedLocalRoots.some((root) =>
      pathContains(root, realDir)
    );

    const evaluated = await Promise.all(
      libraries.map(async (lib) => {
        const rootPaths = await Promise.all(
          (lib.paths ?? (lib.path ? [lib.path] : [])).map((root) =>
            safeRealpathAsync(paths.toHost(root))
          )
        );
        const directLibrary = rootPaths.some((root) =>
          pathContains(root, realDir)
        );
        const libRootName = lib.path ? lastSegment(lib.path).toLowerCase() : "";
        const matchingLibrary =
          directLibrary ||
          (!inMappedRoot &&
            Boolean(libRootName && candidates.has(libRootName)));
        return { lib, directLibrary, matchingLibrary };
      })
    );
    const ordered = evaluated
      .filter(({ directLibrary }) => !inMappedRoot || directLibrary)
      .toSorted(
        (a, b) => Number(b.matchingLibrary) - Number(a.matchingLibrary)
      );

    for (const { lib, matchingLibrary } of ordered) {
      let series;
      try {
        series = await client.getSeries(lib.id);
      } catch {
        continue;
      }
      // Only a matching leaf needs a filesystem check. Preserve Kavita's
      // ordering, including the fallback for unmapped libraries.
      const checks: { series: KavitaSeries; mapped: string }[] = [];
      let direct: KavitaSeries | undefined;
      for (const s of series) {
        if (!s.folderPath) continue;
        const mapped = paths.toHostOrNull(s.folderPath);
        if (
          !mapped &&
          (inMappedRoot ||
            !candidates.has(lastSegment(s.folderPath).toLowerCase()))
        )
          continue;
        if (!mapped || normLocalPath(mapped) === normDir) {
          direct = s;
          break;
        }
        if (folderNames.has(lastSegment(mapped).toLowerCase()))
          checks.push({ series: s, mapped });
      }
      const resolved = await mapLimit(checks, 16, ({ mapped }) =>
        safeRealpathAsync(mapped)
      );
      const hit =
        checks.find((_, i) => resolved[i] === realDir)?.series ?? direct;
      if (hit) {
        if (seriesName) {
          await client.updateSeriesMetadata(hit.id, { name: seriesName });
          log("info", `Updated Kavita series name to "${seriesName}"`);
        }
        await client.scanSeries(lib.id, hit.id);
        log(
          "info",
          `Requested Kavita rescan of series "${seriesName || hit.name}"`
        );
        return;
      }
      if (matchingLibrary) {
        await client.scanLibrary(lib.id);
        log("info", `Requested Kavita rescan of "${lib.name}"`);
        return;
      }
    }
    log(
      "warn",
      "No Kavita library contains this folder — rescan skipped, the periodic scan will pick it up"
    );
  } catch (e) {
    log(
      "warn",
      `Kavita rescan failed: ${e instanceof Error ? e.message : String(e)}`
    );
  }
}
const SCAN_WAIT_TIMEOUT_MS = 30 * 60_000;
// Leave time for a deferred series scan to run before requesting another one.
const EDIT_RESCAN_RETRY_MS = 10 * 60_000;
/**
 * Kavita task-queue polling cadence. `graceMs`: Kavita enqueues scans
 * asynchronously (Hangfire), so an idle isTaskRunning answer right after the
 * request is not proof the scan finished; allow this much time for the task to
 * appear in the queue before trusting an idle read. `settleMs`: how long after
 * the request an idle read may be confirmed early by checking what Kavita has
 * indexed. Tests shorten these values so scan waits do not sleep for real;
 * production never changes them.
 */
export const kavitaScanTiming = {
  pollMs: 5_000,
  graceMs: 15_000,
  settleMs: DEFAULT_SCAN_SETTLE_MS,
};

/** Budget for waiting until a ComicInfo edit shows up in Kavita. Must outlive Kavita's 10-minute deferral of a series scan that arrives while another scan is still in flight, or the wait always times out before the deferred scan can run. */
function editVerifyTimeoutMs(): number {
  const v = Number(process.env.HTOSHO_EDIT_VERIFY_TIMEOUT_MS);
  return Number.isFinite(v) && v > 0 ? v : 20 * 60_000;
}

/**
 * Poll Kavita's task queue until no scan task is running or queued. An idle
 * answer right after a scan request is not proof the scan finished — the task
 * may not have appeared yet — so an idle reading only counts once a task was
 * observed, once the grace window has passed, or once `verify` confirms that
 * Kavita already shows the expected change.
 */
export async function waitForKavitaTasksToDrain(
  client: KavitaClient,
  log: LogFn,
  what: string,
  deadline: number,
  jobId?: number,
  verify?: () => Promise<boolean>
): Promise<ScanOutcome> {
  const outcome = await waitForScan(client, {
    deadline,
    pollMs: kavitaScanTiming.pollMs,
    graceMs: kavitaScanTiming.graceMs,
    settleMs: kavitaScanTiming.settleMs,
    verify,
    checkCancelled:
      jobId === undefined ? undefined : () => throwIfJobCancelled(jobId),
  });
  if (outcome !== "completed")
    log("warn", `Kavita scan for ${what}: ${outcome}`);
  return outcome;
}

/** True when Kavita's chapter number for a file equals the one we wrote (numeric comparison, so "3" matches "3.0"). */
function chapterNumberMatches(actual: string, expected: string): boolean {
  const a = actual.trim();
  const e = expected.trim();
  if (a === e) return true;
  const na = Number(a);
  const ne = Number(e);
  return Number.isFinite(na) && Number.isFinite(ne) && na === ne;
}

type IndexedChapter =
  | { kind: "conflict"; entries: string }
  | { kind: "indexed"; found: string | null };

/** Which chapter Kavita lists `fileName` under, or the conflicting entries when it lists it under several numbers. */
function indexedChapter(
  chapters: KavitaChapterDto[],
  fileName: string
): IndexedChapter {
  const matches = chapters.filter((ch) =>
    (ch.files ?? []).some(
      (f) => f.filePath && path.basename(f.filePath).toLowerCase() === fileName
    )
  );
  const found = matches.length ? chapterNumberText(matches[0].number) : null;
  // Kavita can attach a renumbered file to its new chapter without removing
  // the old chapter's file entry. Check every match so response order cannot
  // turn that inconsistency into either endless retries or false success.
  if (
    found !== null &&
    matches.some(
      (ch) => !chapterNumberMatches(chapterNumberText(ch.number), found)
    )
  ) {
    const entries = matches
      .map((ch) => `chapter ${ch.number ?? ""} (ID ${ch.id})`)
      .join(", ");
    return { kind: "conflict", entries };
  }
  return { kind: "indexed", found };
}

/**
 * Rescan a series until Kavita indexes `file` under the chapter number we just
 * wrote into its ComicInfo. A bare scan request is not enough: Kavita defers a
 * series scan by 10 minutes when another scan (a download-triggered or periodic
 * library scan) is still in flight, so "requested" can stay stale for a long
 * time — exactly how a renumbered archive kept its old chapter and merged into
 * a neighbor's. The wait must outlive that deferral; the check reads the
 * chapters-by-series list, which reflects what Kavita actually has.
 */
export async function rescanAndVerifyChapter(
  client: KavitaClient,
  libraryId: number,
  seriesId: number,
  file: string,
  expectedNumber: string | null,
  log: LogFn,
  jobId: number
): Promise<void> {
  const fileName = path.basename(file).toLowerCase();
  const timeoutMs = editVerifyTimeoutMs();
  const deadline = Date.now() + timeoutMs;
  const target =
    expectedNumber === null
      ? fileName
      : `${fileName} as chapter ${expectedNumber}`;
  const timeoutError = () =>
    new Error(
      `Kavita did not confirm ${target} within ${timeoutMs / 60_000} minutes. ComicInfo.xml was saved — run a manual scan in Kavita`
    );
  const indexedAsExpected = (chapters: KavitaChapterDto[]): boolean => {
    if (expectedNumber === null) return false;
    const indexed = indexedChapter(chapters, fileName);
    return (
      indexed.kind === "indexed" &&
      indexed.found !== null &&
      chapterNumberMatches(indexed.found, expectedNumber)
    );
  };
  const confirmed = () =>
    log(
      "success",
      `Kavita has indexed ${fileName} as chapter ${expectedNumber}`
    );
  // A fast scan can finish before Kavita ever reports it running; checking the
  // chapter list once Kavita is idle ends the wait without the grace window.
  let verifiedEarly = false;
  const verify =
    expectedNumber === null
      ? undefined
      : async () =>
          (verifiedEarly = indexedAsExpected(
            await client.getChaptersBySeries(seriesId)
          ));
  let nextScanAt = 0;
  for (;;) {
    throwIfJobCancelled(jobId);
    if (Date.now() >= deadline) throw timeoutError();
    if (Date.now() >= nextScanAt) {
      await client.scanSeries(libraryId, seriesId);
      nextScanAt = Date.now() + EDIT_RESCAN_RETRY_MS;
      log("info", `Requested Kavita rescan of series ${seriesId}`);
      throwIfJobCancelled(jobId);
      const drained = await waitForKavitaTasksToDrain(
        client,
        log,
        `series ${seriesId}`,
        deadline,
        jobId,
        verify
      );
      throwIfJobCancelled(jobId);
      if (verifiedEarly) {
        confirmed();
        return;
      }
      if (drained === "timed-out") throw timeoutError();
      if (drained === "status-unavailable" && expectedNumber === null)
        throw new Error(
          "ComicInfo.xml was saved, but Kavita scan status could not be verified. Retry after checking the connection."
        );
      if (expectedNumber === null) return; // scan cycle complete; no number to check
    }
    let chapters: KavitaChapterDto[];
    try {
      chapters = await client.getChaptersBySeries(seriesId);
    } catch (error) {
      throwIfJobCancelled(jobId);
      // A deleted/recreated series can return 401 here even with a valid key.
      // Another scan against the same stale ID cannot repair that lookup.
      throw new Error(
        `Could not verify chapter indexing for Kavita series ${seriesId}: ${error instanceof Error ? error.message : String(error)}. ComicInfo.xml was saved — refresh the library and check the current series in Kavita`,
        { cause: error }
      );
    }
    throwIfJobCancelled(jobId);
    if (chapters) {
      const indexed = indexedChapter(chapters, fileName);
      if (indexed.kind === "conflict")
        throw new Error(
          `Kavita indexes ${fileName} under conflicting chapters: ${indexed.entries}. ComicInfo.xml was saved — resolve the duplicate chapter entries in Kavita before retrying`
        );
      if (indexedAsExpected(chapters)) {
        confirmed();
        return;
      }
      const { found } = indexed;
      log(
        "info",
        found === null
          ? `${fileName} not indexed in Kavita yet — waiting for the scan`
          : `Kavita still shows ${fileName} as chapter "${found}" (expected "${expectedNumber}") — waiting for the scan`
      );
    }
    if (Date.now() >= deadline) throw timeoutError();
    await sleep(Math.min(kavitaScanTiming.pollMs, deadline - Date.now()));
  }
}

/** How long a deletion waits for Kavita to drop the file before it settles. */
const DELETION_RESCAN_WAIT_MS = 2 * 60_000;

/**
 * Rescan after an archive was deleted and wait, briefly, until Kavita no longer
 * records it: what the Task's Settle refreshes is read from Kavita. Returns
 * whether it does. The file is gone either way, so nothing here fails the Task;
 * Kavita can defer a series scan by 10 minutes, which is not waited out.
 */
export async function rescanAfterArchiveDeletion(
  client: KavitaClient,
  target: {
    library: { id: number; name: string };
    series: { id: number; name: string };
    /** Kavita drops a series left without files when it scans the library. */
    emptied: boolean;
    /** Rejects when Kavita no longer answers for the series. */
    isDropped: () => Promise<boolean>;
  },
  log: LogFn,
  jobId: number
): Promise<boolean> {
  const { library, series, emptied, isDropped } = target;
  try {
    if (emptied) await client.scanLibrary(library.id);
    else await client.scanSeries(library.id, series.id);
  } catch (e) {
    log(
      "warn",
      `Kavita rescan failed: ${e instanceof Error ? e.message : String(e)}`
    );
    return false;
  }
  const name = emptied ? library.name : series.name;
  log("info", `Requested Kavita rescan of "${name}"`);
  const outcome = await waitForKavitaTasksToDrain(
    client,
    log,
    `"${name}"`,
    Date.now() + DELETION_RESCAN_WAIT_MS,
    jobId,
    isDropped
  );
  // A dropped series has no chapters to ask for, so a refusal once the scan
  // has completed is the expected answer for an emptied one.
  const dropped = await isDropped().catch(
    () => emptied && outcome === "completed"
  );
  if (dropped) log("success", "Kavita no longer lists the file");
  else
    log(
      "warn",
      "Kavita still lists the file; it disappears once Kavita's scan has run"
    );
  return dropped;
}

/**
 * Trigger a Kavita library scan and wait for it to finish so newly ingested
 * folders become series before the matching pass runs. The scan covers every
 * in-scope library regardless of H-Tosho's per-library auto-match override —
 * that setting gates matching, not keeping Kavita's database fresh.
 * Completion is detected with GET /api/Server/is-task-running (true while any
 * task is running or queued): the wait ends once the flag turns off after
 * having been seen, or once the task never appeared within the grace window,
 * or at the deadline with a warning — matching proceeds either way, but a
 * library's baseline is recorded only after a "completed" scan.
 */
export async function runKavitaLibraryScan(
  client: KavitaClient,
  libs: { id: number; name: string; lastModified?: string }[],
  jobId: number,
  log: LogFn
): Promise<ScanOutcome> {
  if (libs.length === 0) return "completed";
  if (libs.length === 1) {
    await client.scanLibrary(libs[0].id);
    log("info", `Requested Kavita scan of "${libs[0].name}"`);
  } else {
    await client.scanAllLibraries();
    log("info", `Requested Kavita scan of all ${libs.length} libraries`);
  }
  return waitForKavitaTasksToDrain(
    client,
    log,
    "library scan",
    Date.now() + SCAN_WAIT_TIMEOUT_MS,
    jobId
  );
}
