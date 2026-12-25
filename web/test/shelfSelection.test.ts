import assert from "node:assert/strict";
import { test } from "node:test";
import type { SeriesRow } from "../src/lib/api/libraries";
import { indexLibraryRows } from "../src/lib/libraryShelf.js";
import {
  runBulkUnmatch,
  selectedShelfRows,
  toggleShelfSelection,
} from "../src/lib/shelfSelection.js";

const shelf = [10, 11, 12, 13, 14, 15];
const toggle = (
  selected: number[],
  id: number,
  anchor: number | null,
  range = true
) => [
  ...toggleShelfSelection(new Set(selected), id, {
    anchor,
    range,
    order: shelf,
  }),
];

test("a plain toggle adds or removes only the clicked series", () => {
  assert.deepEqual(toggle([10], 12, 10, false), [10, 12]);
  assert.deepEqual(toggle([10, 12], 12, 10, false), [10]);
});

test("a range toggle selects every series between the last toggled one and the clicked one", () => {
  assert.deepEqual(
    toggle([11], 14, 11).toSorted((a, b) => a - b),
    [11, 12, 13, 14]
  );
  // Backwards works the same way.
  assert.deepEqual(
    toggle([14], 11, 14).toSorted((a, b) => a - b),
    [11, 12, 13, 14]
  );
});

test("a range toggle on a selected series deselects the whole range", () => {
  assert.deepEqual(toggle([10, 11, 12, 13, 14], 13, 11), [10, 14]);
});

test("without an anchor on the current shelf, a range toggle toggles just the clicked series", () => {
  assert.deepEqual(toggle([], 13, null), [13]);
  // The last toggled series was filtered away.
  assert.deepEqual(toggle([99], 13, 99), [99, 13]);
});

test("the original selection is left untouched", () => {
  const before = new Set([11]);
  toggleShelfSelection(before, 14, { anchor: 11, range: true, order: shelf });
  assert.deepEqual([...before], [11]);
});

const row = (id: number, name: string): SeriesRow => ({
  id,
  name,
  artists: [],
  tags: [],
  status: "unmatched",
});

test("selected series resolve from the shelf index in shelf order, whatever order they were picked in", () => {
  const index = indexLibraryRows([
    row(2, "Two"),
    row(1, "One"),
    row(3, "Three"),
  ]);
  // The Merge dialog names the merged series after the first one.
  assert.deepEqual(
    selectedShelfRows(index.byId, new Set([3, 1, 2])).map((r) => r.name),
    ["Two", "One", "Three"]
  );
});

test("selected series no longer on the shelf are left out", () => {
  const index = indexLibraryRows([row(1, "One")]);
  assert.deepEqual(
    selectedShelfRows(index.byId, new Set([7, 1])).map((r) => r.id),
    [1]
  );
});

test("bulk unmatch reports each finished series and which ones failed", async () => {
  const progress: string[] = [];
  const result = await runBulkUnmatch(
    [row(1, "One"), row(2, "Two"), row(3, "Three"), row(4, "Four")],
    async (id) => {
      if (id === 2) throw new Error("Kavita refused");
      return { coverRepair: id === 3 ? { status: "failed" } : undefined };
    },
    {
      concurrency: 2,
      onProgress: (done, total) => progress.push(`${done}/${total}`),
    }
  );
  assert.deepEqual(progress, ["1/4", "2/4", "3/4", "4/4"]);
  assert.deepEqual(
    result.unmatched.toSorted((a, b) => a - b),
    [1, 3, 4]
  );
  assert.deepEqual(result.failed, [2]);
  assert.equal(result.coverFailed, 1);
});

test("bulk unmatch keeps no more requests in flight than allowed", async () => {
  let inFlight = 0;
  let most = 0;
  await runBulkUnmatch(
    Array.from({ length: 9 }, (_, i) => row(i, `Series ${i}`)),
    async () => {
      most = Math.max(most, ++inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight--;
      return {};
    },
    { concurrency: 3, onProgress: () => {} }
  );
  assert.equal(most, 3);
});
