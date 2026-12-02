import { readableWatchLabel } from "../downloader/GalleryCard";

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
