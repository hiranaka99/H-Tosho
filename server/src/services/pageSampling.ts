/**
 * Which inside pages an image comparison looks at, and what they say together.
 * Pure module; the thresholds are explained in
 * docs/adr/0002-better-edition-search-compares-images.md. Positions count
 * pages from 0.
 */

/** Where the sampled pages of an Owned Copy lie, as shares of its length. */
const SAMPLED_AT = [0.1, 0.25, 0.4, 0.55, 0.7, 0.85];
/** How many pages of a much longer gallery are looked at. */
const MAX_SEARCHED = 120;
/** Fewer usable pages than this say nothing. */
const MIN_USABLE = 3;

/**
 * How a gallery's length compares with an Owned Copy's: `close` when the
 * shorter of the two has at least 70% of the longer one's pages. Null when
 * either length is unknown.
 */
export function compareLengths(
  copyCount: number | undefined,
  galleryCount: number | undefined
): "close" | "longer" | "shorter" | null {
  if (!copyCount || !galleryCount) return null;
  const gap = Math.abs(galleryCount - copyCount);
  // In whole numbers, so that exactly 30% is never lost to rounding.
  if (gap * 10 <= Math.max(copyCount, galleryCount) * 3) return "close";
  return galleryCount > copyCount ? "longer" : "shorter";
}

/** The positions sampled from an Owned Copy of `count` pages. */
export const sampledPositions = (count: number): number[] =>
  count > 0
    ? [...new Set(SAMPLED_AT.map((share) => Math.floor(share * count)))]
    : [];

/**
 * Where a gallery may hold the page an Owned Copy has at `position`, the
 * nearest position first: as many pages away as the two lengths differ by, and
 * one more. A gallery that is much longer (`compareLengths()`) may have the
 * page anywhere, so it is searched whole, up to `MAX_SEARCHED` pages.
 */
export function positionsToSearch(
  position: number,
  copyCount: number,
  galleryCount: number
): number[] {
  const muchLonger = compareLengths(copyCount, galleryCount) === "longer";
  const end = muchLonger ? Math.min(galleryCount, MAX_SEARCHED) : galleryCount;
  const reach = muchLonger
    ? galleryCount
    : Math.abs(galleryCount - copyCount) + 1;
  const positions = [position];
  for (let away = 1; away <= reach; away++)
    positions.push(position + away, position - away);
  return positions.filter((at) => at >= 0 && at < end);
}

/**
 * What became of one sampled page: found in the gallery or missing from it,
 * `blank` when there is next to nothing on it, or `unread` when it, or a page
 * it could have been, could not be fetched or read.
 */
export type SampledPage = "found" | "missing" | "blank" | "unread";

/** What the sampled pages say together; `unread` when too many could not be read to tell. */
export function judgePages(
  sampled: readonly SampledPage[]
): "same" | "different" | "unclear" | "unread" {
  const count = (what: SampledPage) =>
    sampled.filter((page) => page === what).length;
  const found = count("found");
  const usable = found + count("missing");
  if (usable < MIN_USABLE) return count("unread") ? "unread" : "unclear";
  if (found * 2 >= usable) return "same";
  return found * 6 <= usable ? "different" : "unclear";
}
