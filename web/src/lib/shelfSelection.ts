import type { SeriesRow } from "./api";
import type { LibraryEntry } from "./libraryShelf";

/** Selecting series on a Libraries shelf for bulk actions. */

export interface ShelfToggle {
  /** The series toggled last, where a range starts. */
  anchor: number | null;
  /** Shift+click: toggle every series from the anchor to the clicked one. */
  range: boolean;
  /** The series IDs of the current filtered shelf, in shelf order. */
  order: readonly number[];
}

/**
 * The selection after clicking `id`. A range takes the clicked series' new
 * state, so Shift+clicking a selected series deselects the whole range.
 */
export function toggleShelfSelection(
  selected: ReadonlySet<number>,
  id: number,
  { anchor, range, order }: ShelfToggle
): Set<number> {
  const next = new Set(selected);
  const select = !selected.has(id);
  const from = range && anchor !== null ? order.indexOf(anchor) : -1;
  const to = from < 0 ? -1 : order.indexOf(id);
  const ids =
    to < 0 ? [id] : order.slice(Math.min(from, to), Math.max(from, to) + 1);
  for (const each of ids) {
    if (select) next.add(each);
    else next.delete(each);
  }
  return next;
}

/** Looks each selected series up by ID, in the order they were picked, instead of scanning the library. */
export function selectedShelfRows(
  byId: ReadonlyMap<number, LibraryEntry>,
  selected: ReadonlySet<number>
): SeriesRow[] {
  const rows: SeriesRow[] = [];
  for (const id of selected) {
    const entry = byId.get(id);
    if (entry) rows.push(entry.row);
  }
  return rows;
}

export interface BulkUnmatchResult {
  unmatched: number[];
  failed: number[];
  /** Unmatched, but their covers could not be restored. */
  coverFailed: number;
}

/** Unmatches each series with a few requests in flight, reporting every one that finishes. */
export async function runBulkUnmatch(
  targets: readonly SeriesRow[],
  unmatch: (id: number) => Promise<{ coverRepair?: { status: string } | null }>,
  {
    concurrency,
    onProgress,
  }: {
    concurrency: number;
    onProgress: (done: number, total: number) => void;
  }
): Promise<BulkUnmatchResult> {
  const result: BulkUnmatchResult = {
    unmatched: [],
    failed: [],
    coverFailed: 0,
  };
  let next = 0;
  let done = 0;
  const worker = async () => {
    while (next < targets.length) {
      const { id } = targets[next++];
      try {
        const res = await unmatch(id);
        result.unmatched.push(id);
        if (res.coverRepair?.status === "failed") result.coverFailed++;
      } catch {
        result.failed.push(id);
      }
      onProgress(++done, targets.length);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, targets.length) }, worker)
  );
  return result;
}
