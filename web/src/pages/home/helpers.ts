import { readableWatchLabel } from "../downloader/GalleryCard";
import type { Job } from "../../lib/api/jobs";
import { isJobType, type JobType } from "../../../../server/src/contracts/jobs";

const normalize = (value: string) =>
  value
    .normalize("NFKC")
    .trim()
    .toLowerCase()
    .replace(/_/g, " ")
    .replace(/\s+/g, " ");

/**
 * Translate technical Kavita or archive error strings into plain, actionable
 * guidance for Home's Recent activity feed.
 */
export function friendlyActivityError(detail?: string | null): string {
  const raw = detail?.trim();
  if (!raw) return "Metadata sync did not finish.";
  const lower = raw.toLowerCase();
  // Server errors report a status as `HTTP <code>`. A bare number is not one:
  // Kavita errors name the series or volume ("Update series 404 metadata").
  const status = /\bhttp (\d{3})\b/.exec(lower)?.[1];
  if (
    status === "502" ||
    status === "503" ||
    status === "504" ||
    /bad gateway|service unavailable|timed?\s*out|timeout|econnrefused|fetch failed|network/.test(
      lower
    )
  ) {
    return "Kavita didn't respond while saving metadata.";
  }
  if (
    status === "401" ||
    status === "403" ||
    /unauthorized|forbidden|auth key|api key/.test(lower)
  ) {
    return "Kavita rejected the saved Auth Key.";
  }
  if (status === "404" || /not found/.test(lower)) {
    return "Kavita could not find this series.";
  }
  if (/comicinfo|enoent|eacces|eperm|permission|archive|\bcbz\b/.test(lower)) {
    return "Could not update the archive metadata on disk.";
  }
  return `${raw.replace(/[.\s]+$/, "")}.`;
}

/** Extract the Kavita series ID from a `/libraries?series=<id>` activity link. */
export function activitySeriesId(href: string): number | null {
  const match = /^\/libraries\?series=(\d+)(?:&|$)/.exec(href);
  if (!match) return null;
  const id = Number(match[1]);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/**
 * Format Following item metadata without repeating the artist name when the
 * watch label already matches one of the item's artists.
 */
export function formatFollowingMeta({
  artists,
  pageCount,
  label,
}: {
  artists: readonly string[];
  pageCount?: number | null;
  label?: string;
}): string {
  const readableLabel = label ? readableWatchLabel(label).trim() : "";
  const labelKey = readableLabel ? normalize(readableLabel) : "";
  const matchesArtist =
    labelKey !== "" && artists.some((artist) => normalize(artist) === labelKey);
  const parts = [
    artists.join(", "),
    pageCount ? `${pageCount} pages` : "",
    readableLabel && !matchesArtist ? `From ${readableLabel}` : "",
  ].filter(Boolean);
  return parts.join(" · ");
}

/** Return true while focus is inside an editable control or a modal dialog is open. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  if (
    target.closest(
      'input, textarea, select, [contenteditable=""], [contenteditable="true"], [role="dialog"]'
    )
  )
    return true;
  if (target instanceof HTMLElement && target.isContentEditable) return true;
  return Boolean(document.querySelector('[role="dialog"]'));
}

const SETTLED_TASK = new Set(["completed", "failed", "cancelled"]);
/** Whether a Task is still queued or running. */
export const isActive = (job: Job | null | undefined) =>
  job?.status === "queued" || job?.status === "running";

/**
 * The Task of these types Home should show, read from the polled Task list
 * so progress updates without refetching Home's own lists. `known` is the
 * Task Home's reply (or an enqueue reply) named; a newer active Task of the
 * same types, started elsewhere, takes its place. Settling is final: when
 * either source says the Task settled, that wins over one that has not caught up.
 */
export function liveTask(
  jobs: readonly Job[] | undefined,
  types: readonly JobType[],
  known: Job | null | undefined
): Job | null {
  const listed = known ? jobs?.find((job) => job.id === known.id) : undefined;
  const newer = jobs
    ?.filter(
      (job) =>
        isJobType(job.type) &&
        types.includes(job.type) &&
        isActive(job) &&
        job.id > (known?.id ?? 0)
    )
    .toSorted((a, b) => b.id - a.id)[0];
  if (newer) return newer;
  if (!known) return null;
  if (!listed) return known;
  return SETTLED_TASK.has(known.status) && !SETTLED_TASK.has(listed.status)
    ? known
    : listed;
}

/** A Task just queued, from the `{ id }` its enqueue replied with, until the Task list has it. */
export function queuedTask(
  id: number,
  type: JobType,
  known: Job | null | undefined
): Job {
  if (known?.id === id) return known;
  return {
    id,
    type,
    payload: {},
    status: "queued",
    progressCurrent: 0,
    progressTotal: 0,
    result: null,
    errorMessage: null,
    createdAt: new Date().toISOString(),
    startedAt: null,
    finishedAt: null,
    dismissedAt: null,
  };
}
