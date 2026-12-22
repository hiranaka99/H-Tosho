import assert from "node:assert/strict";
import { test } from "node:test";
import type { SeriesRow } from "../src/lib/api/libraries";
import {
  filterLibraryRows,
  indexLibraryRows,
  LIBRARY_SORTS,
  type LibrarySort,
  sortLibraryRows,
  needsReview,
  normalizeStatusFilter,
} from "../src/lib/libraryShelf.js";

const rows: SeriesRow[] = [
  {
    id: 1,
    name: "Moonlit Garden",
    artists: ["Sample Artist"],
    tags: ["Romance", "Slice of Life"],
    status: "matched",
    dateAdded: "2026-10-01",
  },
  {
    id: 2,
    name: "Romance in the Title",
    artists: ["Other Artist"],
    tags: ["Adventure"],
    status: "unmatched",
    dateAdded: "2026-10-02",
  },
  {
    id: 3,
    name: "Quiet Days",
    tags: ["ROMANTIC COMEDY"],
    status: "failed",
    dateAdded: "2026-10-03",
  },
  { id: 4, name: "Legacy entry", status: "unmatched" },
];
/** Index a shelf, then sort it, as the Libraries page does. */
const prepare = (
  shelfRows: readonly SeriesRow[],
  sortBy: LibrarySort,
  threshold?: number
) => sortLibraryRows(indexLibraryRows(shelfRows, threshold), sortBy);

const shelf = prepare(rows, "date-added");
const ids = (query: string, status = "all") =>
  filterLibraryRows(shelf, query, status, false).map(({ row }) => row.id);

test("library search matches saved tags case-insensitively along with titles and artists", () => {
  assert.deepEqual(ids("romance"), [2, 1]);
  assert.deepEqual(ids("  ROMAN  "), [3, 2, 1]);
  assert.deepEqual(ids("sample artist"), [1]);
  assert.deepEqual(ids("garden"), [1]);
});

test("tag-scoped queries ignore title and artist matches", () => {
  assert.deepEqual(ids("tag:romance"), [1]);
  assert.deepEqual(ids("tags:ROMAN"), [3, 1]);
  assert.deepEqual(ids("tag:sample artist"), []);
});

test("multiword tag queries support spaces, quotes and underscores", () => {
  for (const query of [
    "tag:slice of life",
    'tag:"Slice of Life"',
    "tag:slice_of_life",
  ])
    assert.deepEqual(ids(query), [1]);
});

test("tag filters combine with match status and preserve ordering and totals", () => {
  assert.deepEqual(ids("tag:roman", "matched"), [1]);
  assert.deepEqual(ids("tag:roman", "failed"), [3]);
  assert.deepEqual(ids("tag:roman", "unmatched"), []);
  assert.deepEqual(shelf.counts, {
    matched: 1,
    review: 0,
    unmatched: 2,
    failed: 1,
  });
});

test("empty input and legacy rows without tags remain usable", () => {
  assert.deepEqual(ids(" "), [3, 2, 1, 4]);
  assert.deepEqual(ids("tag:"), [3, 2, 1, 4]);
  assert.deepEqual(ids("legacy"), [4]);
});

test("tag filtering includes results beyond the first displayed page", () => {
  const full = prepare(
    Array.from({ length: 85 }, (_, index) => ({
      id: index,
      name: `Series ${index}`,
      status: "unmatched",
      tags: index === 84 ? ["Rare Tag"] : [],
    })),
    "name"
  );
  assert.deepEqual(
    filterLibraryRows(full, "tag:rare", "all", false).map(({ row }) => row.id),
    [84]
  );
});

const triage: SeriesRow[] = [
  { id: 10, name: "Confident", status: "matched", matchScore: 0.95 },
  { id: 11, name: "Shaky", status: "matched", matchScore: 0.62 },
  {
    id: 12,
    name: "Accepted",
    status: "matched",
    matchScore: 0.5,
    confirmed: true,
  },
  { id: 13, name: "Missing", status: "unmatched" },
  { id: 14, name: "Broken", status: "failed" },
  { id: 15, name: "Borderline", status: "matched", matchScore: 0.8 },
];

test("statuses are mutually exclusive: shaky matches count as needs review, not matched", () => {
  const index = prepare(triage, "name");
  assert.deepEqual(index.counts, {
    matched: 3,
    review: 1,
    unmatched: 1,
    failed: 1,
  });
  assert.deepEqual(
    filterLibraryRows(index, "", "review", false).map(({ row }) => row.id),
    [11]
  );
  assert.deepEqual(
    filterLibraryRows(index, "", "matched", false).map(({ row }) => row.id),
    [12, 15, 10]
  );
});

test("the review threshold comes from the caller and the legacy filter id still works", () => {
  assert.equal(needsReview(triage[5]!), false);
  assert.equal(needsReview(triage[5]!, 0.9), true);
  assert.equal(needsReview(triage[2]!), false);
  assert.equal(normalizeStatusFilter("low-score"), "review");
  assert.equal(normalizeStatusFilter("nonsense"), "all");
  const index = prepare(triage, "name", 0.9);
  assert.deepEqual(
    filterLibraryRows(index, "", "low-score", false)
      .map(({ row }) => row.id)
      .toSorted((a, b) => a - b),
    [11, 15]
  );
});

test("confidence sort lists failures, unmatched, then matches from least to most certain", () => {
  const order = filterLibraryRows(
    prepare(triage, "confidence"),
    "",
    "all",
    false
  ).map(({ row }) => row.id);
  assert.deepEqual(order, [14, 13, 11, 15, 10, 12]);
});

test("re-sorting an indexed library reuses its entries in every sort mode", () => {
  const index = indexLibraryRows(rows);
  const original = index.entries.map((entry) => entry.row.id);
  const expected: Record<LibrarySort, number[]> = {
    name: [4, 1, 3, 2],
    "date-added": [3, 2, 1, 4],
    confidence: [3, 4, 2, 1],
  };
  for (const sortBy of LIBRARY_SORTS) {
    const sorted = sortLibraryRows(index, sortBy);
    assert.deepEqual(
      sorted.entries.map((entry) => entry.row.id),
      expected[sortBy]
    );
    for (const entry of sorted.entries)
      assert.ok(index.entries.includes(entry));
    assert.equal(sorted.byId, index.byId);
    assert.equal(sorted.counts, index.counts);
  }
  assert.deepEqual(
    index.entries.map((entry) => entry.row.id),
    original,
    "sorting copies the index instead of reordering it"
  );
});

test("the index looks series up by id", () => {
  const index = indexLibraryRows(triage, 0.9);
  assert.equal(index.byId.get(15)?.row.name, "Borderline");
  assert.equal(index.byId.get(15)?.bucket, "review");
  assert.equal(index.byId.has(99), false);
});

test("filtered rows carry their status bucket", () => {
  const index = prepare(triage, "name");
  assert.deepEqual(
    filterLibraryRows(index, "", "all", false).map(({ row, bucket }) => [
      row.id,
      bucket,
    ]),
    [
      [12, "matched"],
      [15, "matched"],
      [14, "failed"],
      [10, "matched"],
      [13, "unmatched"],
      [11, "review"],
    ]
  );
});

const tagsOf = (query: string) =>
  Object.fromEntries(
    filterLibraryRows(shelf, query, "all", false).map(
      ({ row, matchingTags }) => [row.id, matchingTags]
    )
  );

test("filtered rows list the saved tags that match, in their original case", () => {
  assert.deepEqual(tagsOf("roman"), {
    1: ["Romance"],
    2: [],
    3: ["ROMANTIC COMEDY"],
  });
  assert.deepEqual(tagsOf("tag:slice_of_life"), { 1: ["Slice of Life"] });
  assert.deepEqual(tagsOf("garden"), { 1: [] });
});

test("rows without matching tags share one empty list, so memoized cards keep equal props", () => {
  const [empty, ...rest] = [
    ...filterLibraryRows(shelf, "", "all", false),
    ...filterLibraryRows(shelf, "garden", "all", false),
    ...filterLibraryRows(shelf, "romance in", "all", false),
  ].map(({ matchingTags }) => matchingTags);
  for (const tags of rest) assert.equal(tags, empty);
});
