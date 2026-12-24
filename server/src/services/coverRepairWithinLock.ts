/**
 * Cover repair without the series lock or Protected Merge recovery, for
 * callers that already run inside a mutation lock. Such callers import from
 * here: `coverRepair.ts` reaches the merge module, and through it the
 * downloader and the jobs that call back into repair.
 */
import {
  COVER_REFRESH_TASK_METHODS,
  type KavitaClient,
} from "../kavita/client.js";
import { DEFAULT_SCAN_SETTLE_MS, waitForScan } from "../kavita/scans.js";
import type {
  AutomaticCoverRepair,
  CoverRepairOutcome,
} from "../contracts/coverRepair.js";
import { errMsg } from "../lib/errors.js";
import { sleep } from "../lib/http.js";
import { readCoverImage } from "../lib/cbz.js";
import {
  captureMetadataHistoryBefore,
  UnchangedOperationError,
  withMetadataHistory,
} from "./metadataHistory.js";
import { getFieldPolicy } from "./fieldPolicies.js";
import { invalidateSeriesCoverCache } from "./seriesCoverCache.js";
import { resolveOwnSeriesArchives } from "./seriesFiles.js";

/**
 * How long a repair waits for Kavita's forced refresh to produce a cover.
 * Kavita queues the refresh as a background cover task and answers at once.
 * `settleMs`: how long an idle task status must have lasted before it counts
 * as the task having finished rather than not yet having appeared. Tests
 * shorten these values.
 */
export const coverRepairTiming = {
  pollMs: 1_000,
  settleMs: DEFAULT_SCAN_SETTLE_MS,
  timeoutMs: 20_000,
};

/** A repair that could not produce a cover. The series was left as it was. */
export class CoverRepairError extends UnchangedOperationError {
  override name = "CoverRepairError";
}

export interface CoverRepairOptions {
  /**
   * True for automatic repair: a cover in the series' Field Policy is left
   * alone. False for an explicit user action, which is the approval a
   * Protected Field requires.
   */
  respectFieldPolicy: boolean;
  signal?: AbortSignal;
  jobId?: number;
}

export type CoverRepairClient = Pick<
  KavitaClient,
  | "getSeriesDto"
  | "getSeriesMetadata"
  | "getServerInfo"
  | "getSeriesCoverForHistory"
  | "getVolumeCoverForHistory"
  | "getVolumeForCoverHistory"
  | "refreshSeriesMetadata"
  | "getLibraries"
  | "getChaptersBySeries"
  | "updateSeriesCover"
  | "isTaskRunning"
>;

const hasCover = (series: { coverImage?: string | null }) =>
  typeof series.coverImage === "string" && series.coverImage !== "";

/**
 * Restore a missing series cover in Kavita, for a caller that already holds
 * `series:<id>` (or `*`); the lock is not re-entrant. `repairSeriesCover` in
 * `coverRepair.ts` takes the lock itself.
 */
export async function repairSeriesCoverWithinLock(
  client: CoverRepairClient,
  seriesId: number,
  options: CoverRepairOptions
): Promise<CoverRepairOutcome> {
  if (
    options.respectFieldPolicy &&
    getFieldPolicy(seriesId).lockedFields.includes("cover")
  )
    return { status: "protected" };
  // One series read serves the presence check, the history's before
  // snapshot, and the refresh request.
  const before = await captureMetadataHistoryBefore(client, seriesId);
  const { series } = before;
  if (hasCover(series)) return { status: "present" };
  const outcome = await withMetadataHistory(
    client,
    seriesId,
    "cover-repair",
    {},
    async (journal): Promise<CoverRepairOutcome> => {
      // Nothing has run since the before read, so the capture reuses it.
      await journal.captureSeriesCover(series);
      await client.refreshSeriesMetadata(series.libraryId, seriesId);
      if (await refreshedCover(client, seriesId, options.signal)) {
        journal.setOrigin("cover-regenerated");
        return { status: "repaired", path: "kavita-refresh" };
      }
      const page = await firstPage(client, series);
      if (page.kind === "no-archives")
        throw new CoverRepairError(
          `Kavita's refresh did not regenerate the cover. ${page.reason}`
        );
      if (page.kind === "unreadable")
        throw new CoverRepairError(
          `Kavita's refresh did not regenerate the cover and none of the series' ${page.archives === 1 ? "1 CBZ file" : `${page.archives} CBZ files`} has a readable first page (folder: ${page.dir}). Check that the archives are valid CBZ files with image pages, then retry.`
        );
      journal.setOrigin("cover-first-page");
      journal.beginCoverWrite({ kind: "series" }, false);
      // Unlocked, so a provider cover or a later Kavita refresh can replace it.
      await client.updateSeriesCover(seriesId, page.data, false);
      journal.acknowledgeCoverWrite({ kind: "series" });
      return { status: "repaired", path: "first-page" };
    },
    options.jobId,
    before
  );
  invalidateSeriesCoverCache(seriesId);
  return outcome;
}

export interface AutomaticCoverRepairOptions {
  log: (level: "info" | "warn", message: string) => void;
  signal?: AbortSignal;
  jobId?: number;
}

/**
 * Automatic repair after one of H-Tosho's own operations, for a caller that
 * already holds `series:<id>` (or `*`). `cover` is the cover the caller last
 * read from Kavita: a series that has one costs no extra request. Respects the
 * Field Policy. A failed repair is logged as a warning and returned, and does
 * not fail the operation; cancellation still propagates.
 */
export async function repairMissingCoverWithinLock(
  client: CoverRepairClient,
  series: { id: number; name: string; cover?: string | null },
  options: AutomaticCoverRepairOptions
): Promise<AutomaticCoverRepair> {
  if (series.cover) return { status: "present" };
  try {
    const outcome = await repairSeriesCoverWithinLock(client, series.id, {
      respectFieldPolicy: true,
      signal: options.signal,
      jobId: options.jobId,
    });
    if (outcome.status === "repaired")
      options.log(
        "info",
        outcome.path === "kavita-refresh"
          ? `Kavita regenerated the missing cover of "${series.name}"`
          : `Generated the missing cover of "${series.name}" from its first page`
      );
    return outcome;
  } catch (error) {
    if (options.signal?.aborted) throw error;
    return coverRepairFailed(series, errMsg(error), options);
  }
}

/** Report an automatic repair that could not run or failed. */
export function coverRepairFailed(
  series: { name: string },
  error: string,
  options: Pick<AutomaticCoverRepairOptions, "log">
): AutomaticCoverRepair {
  options.log(
    "warn",
    `Could not repair the missing cover of "${series.name}": ${error}`
  );
  return { status: "failed", error };
}

/**
 * Whether Kavita's refresh produced a cover. Waits until Kavita's cover task
 * has finished (idle, then settled, as scan waits do) and reads the series
 * once; a refresh that finished without a cover is not waited on further.
 * When Kavita cannot report its task status, polls the series instead until a
 * cover appears or the wait runs out.
 */
async function refreshedCover(
  client: CoverRepairClient,
  seriesId: number,
  signal?: AbortSignal
): Promise<boolean> {
  const deadline = Date.now() + coverRepairTiming.timeoutMs;
  const outcome = await waitForScan(
    { isTaskRunning: () => client.isTaskRunning(COVER_REFRESH_TASK_METHODS) },
    {
      deadline,
      pollMs: coverRepairTiming.pollMs,
      // An idle status counts as finished once the settle window has passed.
      graceMs: coverRepairTiming.settleMs,
      settleMs: coverRepairTiming.settleMs,
      signal,
    }
  );
  if (outcome !== "status-unavailable")
    return hasCover(await client.getSeriesDto(seriesId, signal));
  for (;;) {
    if (hasCover(await client.getSeriesDto(seriesId, signal))) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(coverRepairTiming.pollMs, remaining), signal);
  }
}

type FirstPage =
  | { kind: "found"; data: Buffer }
  /** H-Tosho reached no CBZ file it can tell to be the series' own. */
  | { kind: "no-archives"; reason: string }
  /** It reached the archives, but none has a readable image page. */
  | { kind: "unreadable"; dir: string; archives: number };

/** The first page of the series' first archive that has one. */
async function firstPage(
  client: CoverRepairClient,
  series: { id: number; libraryId: number; folderPath?: string | null }
): Promise<FirstPage> {
  const { dir, files, reason } = await resolveOwnSeriesArchives(
    client,
    await client.getLibraries(),
    series,
    "root"
  );
  if (dir === null)
    return {
      kind: "no-archives",
      reason,
    };
  if (!files.length)
    return {
      kind: "no-archives",
      reason: `No CBZ files were found in the series folder (${dir}). Check that the folder is mounted and contains CBZ archives, then retry.`,
    };
  for (const file of files) {
    const image = await readCoverImage(file);
    if (image) return { kind: "found", data: image.data };
  }
  return { kind: "unreadable", dir, archives: files.length };
}
