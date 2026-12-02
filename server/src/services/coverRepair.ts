import type { KavitaClient } from "../kavita/client.js";
import type { CoverRepairOutcome } from "../contracts/coverRepair.js";
import { libraryMutations } from "../lib/mutations.js";
import { sleep } from "../lib/http.js";
import { readCoverImage } from "../lib/cbz.js";
import { protectedMerge } from "../merge/index.js";
import {
  UnchangedOperationError,
  withMetadataHistory,
} from "./metadataHistory.js";
import { getFieldPolicy } from "./fieldPolicies.js";
import { invalidateSeriesCoverCache } from "./seriesCoverCache.js";
import {
  resolveSeriesArchives,
  unreachableSeriesFiles,
} from "./seriesFiles.js";

/**
 * How long a repair waits for Kavita's forced refresh to produce a cover.
 * Kavita queues the refresh and answers at once. Tests shorten both values.
 */
export const coverRepairTiming = { pollMs: 1_000, timeoutMs: 20_000 };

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

type CoverRepairClient = Pick<
  KavitaClient,
  | "getSeriesDto"
  | "getSeriesMetadata"
  | "getServerInfo"
  | "getSeriesCoverForHistory"
  | "getVolumeCoverForHistory"
  | "getVolumeForCoverHistory"
  | "refreshSeriesMetadata"
  | "getLibraries"
  | "updateSeriesCover"
>;

const hasCover = (series: { coverImage?: string | null }) =>
  typeof series.coverImage === "string" && series.coverImage !== "";

/** Restore a missing series cover in Kavita. Takes the series mutation lock. */
export function repairSeriesCover(
  client: CoverRepairClient,
  seriesId: number,
  options: CoverRepairOptions
): Promise<CoverRepairOutcome> {
  return libraryMutations.run(
    [`series:${seriesId}`],
    async () => {
      await protectedMerge.recoverSeriesWithinLock(seriesId);
      return repairSeriesCoverWithinLock(client, seriesId, options);
    },
    options.signal
  );
}

/** {@link repairSeriesCover} for a caller that already holds `series:<id>`. */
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
  if (hasCover(await client.getSeriesDto(seriesId)))
    return { status: "present" };
  const outcome = await withMetadataHistory(
    client,
    seriesId,
    "cover-repair",
    {},
    async (journal): Promise<CoverRepairOutcome> => {
      await journal.captureSeriesCover();
      const series = await client.getSeriesDto(seriesId);
      await client.refreshSeriesMetadata(series.libraryId, seriesId);
      if (await refreshedCover(client, seriesId, options.signal)) {
        journal.setOrigin("cover-regenerated");
        return { status: "repaired", path: "kavita-refresh" };
      }
      const page = await firstPage(client, series);
      if (!page)
        throw new CoverRepairError(
          `Kavita's refresh did not regenerate the cover and ${unreachableSeriesFiles(series)}, then retry.`
        );
      journal.setOrigin("cover-first-page");
      journal.beginCoverWrite({ kind: "series" }, false);
      // Unlocked, so a provider cover or a later Kavita refresh can replace it.
      await client.updateSeriesCover(seriesId, page, false);
      journal.acknowledgeCoverWrite({ kind: "series" });
      return { status: "repaired", path: "first-page" };
    },
    options.jobId
  );
  invalidateSeriesCoverCache(seriesId);
  return outcome;
}

/** Poll Kavita until the refreshed series reports a cover, or the wait runs out. */
async function refreshedCover(
  client: CoverRepairClient,
  seriesId: number,
  signal?: AbortSignal
): Promise<boolean> {
  const deadline = Date.now() + coverRepairTiming.timeoutMs;
  for (;;) {
    if (hasCover(await client.getSeriesDto(seriesId, signal))) return true;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return false;
    await sleep(Math.min(coverRepairTiming.pollMs, remaining), signal);
  }
}

/** The first page of the series' first archive that has one. */
async function firstPage(
  client: CoverRepairClient,
  series: { libraryId: number; folderPath?: string | null }
): Promise<Buffer | null> {
  const { files } = await resolveSeriesArchives(client, series);
  for (const file of files) {
    const image = await readCoverImage(file);
    if (image) return image.data;
  }
  return null;
}
