import { isSampledContext } from "../../../server/src/contracts/jobs";
import type { Job } from "./api/jobs";
import { isActive } from "./jobStatus";

export type SeriesTarget = { id: number; name: string };

const seriesByJob = new WeakMap<Job, readonly SeriesTarget[]>();

/**
 * The affected series to show: the recorded ones, plus unnamed command
 * targets. A sampled list stays a sample; `jobSeriesCount` has the total.
 * Derived once per Task object, so every row, cover, and summary reading it
 * shares one list.
 */
export function jobSeries(job: Job): readonly SeriesTarget[] {
  let cached = seriesByJob.get(job);
  if (!cached) {
    cached = deriveJobSeries(job);
    seriesByJob.set(job, cached);
  }
  return cached;
}

/** How many series the Task affects, including those outside a sample. */
export function jobSeriesCount(job: Job): number {
  return Math.max(job.context?.seriesCount ?? 0, jobSeries(job).length);
}

function deriveJobSeries(job: Job): SeriesTarget[] {
  const targets = job.context?.series ?? [];
  if (isSampledContext(job.context)) return targets;
  const ids = [
    job.payload.seriesId,
    ...(Array.isArray(job.payload.seriesIds)
      ? (job.payload.seriesIds as unknown[])
      : []),
  ];
  const series = new Map(targets.map((target) => [target.id, target]));
  for (const id of ids) {
    if (
      typeof id === "number" &&
      Number.isSafeInteger(id) &&
      id > 0 &&
      !series.has(id)
    ) {
      series.set(id, { id, name: `Series #${id}` });
    }
  }
  return [...series.values()];
}

/** Task types whose work can replace a series' cover in Kavita. */
const COVER_CHANGING = new Set([
  "apply-series",
  "match-library",
  "match-series",
  "match-unmatched",
  "merge-series",
  "restore-metadata",
  "undo-task",
  "scan-new",
  "sync-series",
]);

export type SeriesCoverUrl = (seriesId: number) => string;

/**
 * Cover URLs for Task rows. Every Task naming a series shares one cacheable URL
 * for it, whatever its status; the URL changes only once a cover-changing Task
 * for that series Settles (or for every series, when the Task recorded only a
 * sample of them), and never goes back once its Task leaves the list.
 */
export function createSeriesCovers(base: string) {
  const versions = new Map<number, string>();
  // A Task that recorded only a sample of its series may have changed any
  // cover, so its change applies to every series.
  let everySeries: string | undefined;
  const lookup = (): SeriesCoverUrl => {
    const snapshot = new Map(versions);
    const floor = everySeries;
    return (seriesId) => {
      const own = snapshot.get(seriesId);
      const version =
        own === undefined || (floor !== undefined && floor > own) ? floor : own;
      return `/api/kavita/series/${seriesId}/cover?v=${encodeURIComponent(version ?? base)}`;
    };
  };
  let current = lookup();
  return {
    /** Record Settled cover changes; the same lookup comes back while nothing changed. */
    observe(jobs: readonly Job[]): SeriesCoverUrl {
      let changed = false;
      for (const job of jobs) {
        if (!COVER_CHANGING.has(job.type) || isActive(job) || !job.finishedAt)
          continue;
        // Finish times share one sortable format, so the newest change compares highest.
        const version = `${job.finishedAt}#${job.id}`;
        if (job.type === "undo-task" || isSampledContext(job.context)) {
          if (everySeries !== undefined && everySeries >= version) continue;
          everySeries = version;
          changed = true;
          continue;
        }
        for (const { id } of jobSeries(job)) {
          const known = versions.get(id);
          // Keep the newest change: a later Task supersedes an older one's cover.
          if (known !== undefined && known >= version) continue;
          versions.set(id, version);
          changed = true;
        }
      }
      if (changed) current = lookup();
      return current;
    },
  };
}

/** Shared for the page's lifetime, so revisiting Tasks reuses the same URLs. */
export const seriesCovers = createSeriesCovers(Date.now().toString(36));
