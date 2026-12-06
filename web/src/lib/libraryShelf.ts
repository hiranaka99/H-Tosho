import type { SeriesRow } from "./api";

/** Fallback until the server reports its own threshold (`/series/low-confidence`). */
export const DEFAULT_REVIEW_THRESHOLD = 0.8;

export const LIBRARY_SORTS = ["name", "date-added", "confidence"] as const;
export type LibrarySort = (typeof LIBRARY_SORTS)[number];
/** Every row falls in exactly one bucket, so counts and filters always agree. */
export type LibraryBucket =
  "matched" | "review" | "unmatched" | "failed" | "other";
export type LibraryStatusFilter = "all" | Exclude<LibraryBucket, "other">;

export function needsReview(
  row: SeriesRow,
  threshold = DEFAULT_REVIEW_THRESHOLD
): boolean {
  return (
    row.status === "matched" &&
    !row.confirmed &&
    typeof row.matchScore === "number" &&
    row.matchScore < threshold
  );
}

export function rowBucket(
  row: SeriesRow,
  threshold = DEFAULT_REVIEW_THRESHOLD
): LibraryBucket {
  if (needsReview(row, threshold)) return "review";
  if (
    row.status === "matched" ||
    row.status === "unmatched" ||
    row.status === "failed"
  )
    return row.status;
  return "other";
}

/** Older sessions stored `low-score` for the review filter. */
export function normalizeStatusFilter(value: unknown): LibraryStatusFilter {
  if (value === "low-score") return "review";
  return value === "matched" ||
    value === "review" ||
    value === "unmatched" ||
    value === "failed"
    ? value
    : "all";
}

export function normalizeSort(value: unknown): LibrarySort {
  return value === "name" || value === "confidence" ? value : "date-added";
}

/** Lower means less certain: failures, then unmatched, then matches by score. */
function confidence(row: SeriesRow): number {
  if (row.status === "failed") return -2;
  if (row.status === "unmatched") return -1;
  if (row.confirmed) return 1;
  return typeof row.matchScore === "number" ? row.matchScore : 1;
}

/** Same ordering as `String#localeCompare()` with no arguments, built once instead of per comparison. */
const NAME_COLLATOR = new Intl.Collator();

/** One series with its search text lowercased and its date parsed once per library update. */
export interface LibraryEntry {
  row: SeriesRow;
  /** Where the series stands in the library as listed, before any sort. */
  position: number;
  bucket: LibraryBucket;
  name: string;
  artists: string[];
  tags: string[];
  dateAdded: number;
}

export interface LibraryIndex {
  entries: LibraryEntry[];
  byId: ReadonlyMap<number, LibraryEntry>;
  counts: Record<Exclude<LibraryBucket, "other">, number>;
}

/** Index once per library update; changing the sort order reuses the index. */
export function indexLibraryRows(
  rows: readonly SeriesRow[],
  threshold = DEFAULT_REVIEW_THRESHOLD
): LibraryIndex {
  const byId = new Map<number, LibraryEntry>();
  const counts = { matched: 0, review: 0, unmatched: 0, failed: 0 };
  const entries = rows.map((row, position) => {
    const bucket = rowBucket(row, threshold);
    if (bucket !== "other") counts[bucket]++;
    const entry: LibraryEntry = {
      row,
      position,
      bucket,
      name: row.name.toLowerCase(),
      artists: (row.artists ?? []).map((artist) => artist.toLowerCase()),
      tags: (row.tags ?? []).map((tag) => tag.toLowerCase()),
      dateAdded: Date.parse(row.dateAdded ?? "") || 0,
    };
    byId.set(row.id, entry);
    return entry;
  });
  return { entries, byId, counts };
}

const byName = (a: LibraryEntry, b: LibraryEntry) =>
  NAME_COLLATOR.compare(a.row.name, b.row.name);
// Unknown dates stay last; name ordering resolves ties consistently.
const COMPARATORS: Record<
  LibrarySort,
  (a: LibraryEntry, b: LibraryEntry) => number
> = {
  name: byName,
  "date-added": (a, b) => b.dateAdded - a.dateAdded || byName(a, b),
  confidence: (a, b) => confidence(a.row) - confidence(b.row) || byName(a, b),
};

/** Sorts a shallow copy of the indexed entries; the index itself is left as is. */
export function sortLibraryRows(
  index: LibraryIndex,
  sortBy: LibrarySort
): LibraryIndex {
  return { ...index, entries: index.entries.toSorted(COMPARATORS[sortBy]) };
}

export function prepareLibraryRows(
  rows: readonly SeriesRow[],
  sortBy: LibrarySort,
  threshold = DEFAULT_REVIEW_THRESHOLD
): LibraryIndex {
  return sortLibraryRows(indexLibraryRows(rows, threshold), sortBy);
}

export function librarySearchTerm(query: string) {
  const input = query.trim().toLowerCase();
  const tagQuery = /^tags?:\s*(.*)$/s.exec(input);
  const q = tagQuery
    ? tagQuery[1].replace(/^"|"$/g, "").replace(/_/g, " ").trim()
    : input;
  return { q, tagsOnly: Boolean(tagQuery) };
}

/** Shared by every row without matching tags, so memoized cards see an unchanged prop. */
export const NO_MATCHING_TAGS: readonly string[] = Object.freeze([]);

export interface LibraryShelfRow {
  row: SeriesRow;
  bucket: LibraryBucket;
  /** The row's saved tags that contain the search term, in their original case. */
  matchingTags: readonly string[];
}

export function filterLibraryRows(
  index: LibraryIndex,
  query: string,
  statusFilter: string,
  review: boolean
): LibraryShelfRow[] {
  const { q, tagsOnly } = librarySearchTerm(query);
  const status = normalizeStatusFilter(statusFilter);
  const result: LibraryShelfRow[] = [];
  for (const { row, bucket, name, artists, tags } of index.entries) {
    if (!review && status !== "all" && bucket !== status) continue;
    if (!q) {
      result.push({ row, bucket, matchingTags: NO_MATCHING_TAGS });
      continue;
    }
    const matching = (row.tags ?? []).filter((_, i) => tags[i]?.includes(q));
    if (
      matching.length ||
      (!tagsOnly &&
        (name.includes(q) || artists.some((artist) => artist.includes(q))))
    )
      result.push({
        row,
        bucket,
        matchingTags: matching.length ? matching : NO_MATCHING_TAGS,
      });
  }
  return result;
}
