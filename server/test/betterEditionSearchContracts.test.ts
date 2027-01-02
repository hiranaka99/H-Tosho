import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  compareWithCopy,
  describeBetterEditionSearch,
  describeLaneStop,
  readBetterEditionSearchSummary,
} from "../src/contracts/betterEditionSearch.js";
import { hasWarnings } from "../src/contracts/jobAttention.js";

const size = (width: number, height: number) => ({ width, height });
const stopped = (artistsLeft: number) =>
  describeLaneStop("nhentai", {
    reason: "3 queries in a row failed",
    artistsLeft,
  });

describe("Better Edition copy comparison", () => {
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
});

describe("Better Edition Search summary", () => {
  const summary = {
    providers: [
      { source: "hitomi", artistsSearched: 12, limitReached: [] },
      {
        source: "nhentai",
        artistsSearched: 1,
        limitReached: ["Prolific Artist", "Another Artist"],
      },
    ],
    newFinds: 3,
    missingMetadata: 2,
  };

  test("a Better Edition Search summary says what each Doujin Provider covered, what was found and what was left out", () => {
    const read = readBetterEditionSearchSummary(summary);
    assert.ok(read);
    assert.deepEqual(describeBetterEditionSearch(read), [
      "Hitomi.la: 12 artists searched",
      "nHentai: 1 artist searched",
      "3 new finds",
      "2 copies not searched for lack of title or artist metadata",
      "nHentai has more than 100 results for Prolific Artist, Another Artist; only the first 100 were read",
    ]);
  });

  test("artists skipped as recently searched are stated beside the artists searched, and are not a warning", () => {
    const skipping = {
      providers: [
        {
          source: "hitomi",
          artistsSearched: 1,
          artistsRecentlySearched: 40,
          limitReached: [],
        },
        {
          source: "nhentai",
          artistsSearched: 0,
          artistsRecentlySearched: 41,
          limitReached: [],
        },
      ],
      newFinds: 0,
      missingMetadata: 0,
    };
    const read = readBetterEditionSearchSummary(skipping);
    assert.ok(read);
    assert.deepEqual(describeBetterEditionSearch(read), [
      "Hitomi.la: 1 artist searched, 40 skipped as recently searched",
      "nHentai: 0 artists searched, 41 skipped as recently searched",
      "No new finds",
    ]);
    assert.equal(hasWarnings(skipping), false);
    assert.equal(
      readBetterEditionSearchSummary({
        ...skipping,
        providers: [
          { ...skipping.providers[0], artistsRecentlySearched: "40" },
        ],
      }),
      null
    );
  });

  test("a search that found nothing and left nothing out says so briefly", () => {
    const read = readBetterEditionSearchSummary({
      providers: [{ source: "hitomi", artistsSearched: 0, limitReached: [] }],
      newFinds: 0,
      missingMetadata: 0,
    });
    assert.ok(read);
    assert.deepEqual(describeBetterEditionSearch(read), [
      "Hitomi.la: 0 artists searched",
      "No new finds",
    ]);
    assert.deepEqual(
      describeBetterEditionSearch({ ...read, newFinds: 1, missingMetadata: 1 }),
      [
        "Hitomi.la: 0 artists searched",
        "1 new find",
        "1 copy not searched for lack of title or artist metadata",
      ]
    );
  });

  test("galleries that could not be compared are stated as information, and a summary from before they were counted says nothing of them", () => {
    const counted = { ...summary, galleriesNotCompared: 2 };
    const read = readBetterEditionSearchSummary(counted);
    assert.ok(read);
    const line =
      "2 galleries could not be fully compared, because images could not be fetched or read";
    assert.ok(describeBetterEditionSearch(read).includes(line));
    assert.ok(
      describeBetterEditionSearch({
        ...read,
        galleriesNotCompared: 1,
      }).includes(
        "1 gallery could not be fully compared, because images could not be fetched or read"
      )
    );
    assert.equal(hasWarnings(counted), false);

    const earlier = readBetterEditionSearchSummary(summary);
    assert.ok(earlier);
    assert.deepEqual(
      describeBetterEditionSearch(read).filter((entry) => entry !== line),
      describeBetterEditionSearch(earlier)
    );
  });

  test("a result that is not a Better Edition Search summary is not read as one", () => {
    assert.equal(readBetterEditionSearchSummary(null), null);
    assert.equal(readBetterEditionSearchSummary({ processed: 1 }), null);
    assert.equal(
      readBetterEditionSearchSummary({
        ...summary,
        providers: [{ source: "elsewhere", artistsSearched: 1 }],
      }),
      null
    );
  });

  test("a summary with copies left out or artists cut short is not a warning", () => {
    assert.equal(hasWarnings(summary), false);
  });

  test("a summary says which Doujin Provider had failed queries and which one stopped, and both are warnings", () => {
    const read = readBetterEditionSearchSummary({
      providers: [
        { source: "hitomi", artistsSearched: 12, limitReached: [], failed: 1 },
        {
          source: "nhentai",
          artistsSearched: 1,
          limitReached: [],
          failed: 5,
          stopped: { reason: "3 queries in a row failed", artistsLeft: 4 },
        },
      ],
      newFinds: 3,
      missingMetadata: 0,
    });
    assert.ok(read);
    assert.deepEqual(describeBetterEditionSearch(read), [
      "Hitomi.la: 12 artists searched",
      "nHentai: 1 artist searched",
      "3 new finds",
      "Hitomi.la: 1 query failed and is left for the next search",
      "nHentai: 5 queries failed and are left for the next search",
      "nHentai stopped: 3 queries in a row failed; 4 artists left for the next search",
    ]);
    assert.equal(hasWarnings(read), true);
    assert.equal(
      hasWarnings({
        ...read,
        providers: [read.providers[0]],
      }),
      true,
      "one failed query is enough"
    );
  });

  test("a Doujin Provider that stopped with one artist left, or none, says so", () => {
    assert.equal(
      stopped(1),
      "nHentai stopped: 3 queries in a row failed; 1 artist left for the next search"
    );
    // Every artist had a completed query in another language.
    assert.equal(stopped(0), "nHentai stopped: 3 queries in a row failed");
  });
});
