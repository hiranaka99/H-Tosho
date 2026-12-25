import assert from "node:assert/strict";
import { test } from "node:test";
import { compareWithCopy } from "../src/contracts/betterEditionSearch.js";

const size = (width: number, height: number) => ({ width, height });
const large = size(1000, 1400);

test("a find is compared with its Owned Copy only on what both sides have, and only a clear loss is noted", () => {
  const cases: [
    find: Parameters<typeof compareWithCopy>[0],
    copy: Parameters<typeof compareWithCopy>[1],
    facts: string[] | undefined,
    notes?: string[],
  ][] = [
    // 70% of the pixels and two pages fewer are the last to pass without a note.
    [
      { pageCount: 30, pageSize: size(700, 1400) },
      { pageCount: 32, pageSize: large },
      ["1000×1400 → 700×1400", "32 → 30 pages"],
      [],
    ],
    [
      { pageCount: 29, pageSize: size(699, 1400) },
      { pageCount: 32, pageSize: large },
      ["1000×1400 → 699×1400", "32 → 29 pages"],
      ["Lower resolution", "Fewer pages"],
    ],
    [
      { pageCount: 12 },
      { pageCount: 32, pageSize: large },
      ["32 → 12 pages"],
      ["Fewer pages"],
    ],
    [
      { pageCount: null, pageSize: size(500, 700) },
      { pageSize: large },
      ["1000×1400 → 500×700"],
      ["Lower resolution"],
    ],
    [{ pageCount: 20 }, {}, undefined],
  ];
  for (const [find, copy, facts, notes] of cases) {
    const comparison = compareWithCopy(find, copy);
    assert.deepEqual(comparison?.facts, facts);
    assert.deepEqual(comparison?.notes, notes);
  }
});
