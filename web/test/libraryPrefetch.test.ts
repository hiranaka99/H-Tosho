import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import {
  nextPageCovers,
  prefetchLibrary,
  warmCovers,
} from "../src/lib/libraryPrefetch.js";
import { queryKeys } from "../src/lib/queryKeys.js";

const coverOf = (row: { cover?: string | null }) => row.cover;

test("warmCovers skips constrained links and only requests recent covers once at low priority", (t) => {
  const requests: string[] = [];
  class TestImage {
    fetchPriority = "auto";
    set src(url: string) {
      requests.push(`${url}:${this.fetchPriority}`);
    }
  }
  Reflect.set(globalThis, "Image", TestImage);
  t.after(() => {
    Reflect.deleteProperty(globalThis, "Image");
    Reflect.deleteProperty(navigator, "connection");
  });
  for (const connection of [
    { saveData: true },
    { effectiveType: "2g" },
    { effectiveType: "slow-2g" },
  ]) {
    Reflect.set(navigator, "connection", connection);
    warmCovers(["/first"]);
  }
  assert.deepEqual(requests, []);
  Reflect.deleteProperty(navigator, "connection");
  warmCovers(["/first", "/first"]);
  assert.deepEqual(requests, ["/first:low"]);
  warmCovers(Array.from({ length: 512 }, (_, i) => `/cover/${i}`));
  requests.length = 0;
  warmCovers(["/first", "/cover/511"]);
  assert.deepEqual(requests, ["/first:low"]);
});

const rows = Array.from({ length: 95 }, (_, index) => ({
  id: index + 1,
  name: `Series ${index + 1}`,
  status: "matched",
  cover: `/api/kavita/series/${index + 1}/cover`,
}));

test("nextPageCovers lists the first six covers of the following page", () => {
  assert.deepEqual(nextPageCovers(rows, 1, 40, coverOf), [
    "/api/kavita/series/41/cover",
    "/api/kavita/series/42/cover",
    "/api/kavita/series/43/cover",
    "/api/kavita/series/44/cover",
    "/api/kavita/series/45/cover",
    "/api/kavita/series/46/cover",
  ]);
  assert.deepEqual(nextPageCovers(rows, 2, 40, coverOf), [
    "/api/kavita/series/81/cover",
    "/api/kavita/series/82/cover",
    "/api/kavita/series/83/cover",
    "/api/kavita/series/84/cover",
    "/api/kavita/series/85/cover",
    "/api/kavita/series/86/cover",
  ]);
});

test("nextPageCovers is empty on the last page and skips books without a loadable cover", () => {
  assert.deepEqual(nextPageCovers(rows, 3, 40, coverOf), []);
  const sparse = [
    ...rows.slice(0, 40),
    { id: 900, name: "No cover", status: "matched", cover: null },
    { id: 901, name: "Blank", status: "matched", cover: "" },
    { id: 902, name: "Data URI", status: "matched", cover: "data:x" },
    { id: 903, name: "Remote", status: "matched", cover: "https://a.test/c" },
  ];
  assert.deepEqual(nextPageCovers(sparse, 1, 40, coverOf), [
    "https://a.test/c",
  ]);
});

test("prefetchLibrary loads a library's series and auto-match settings once while they are fresh", async () => {
  const qc = new QueryClient();
  const calls: string[] = [];
  const load = {
    librarySeries: async (id: number) => {
      calls.push(`series:${id}`);
      return [rows[0]];
    },
    libraryOverride: async (id: number) => {
      calls.push(`override:${id}`);
      return { libraryId: id, priority: [], autoMatch: true };
    },
  };
  await prefetchLibrary(qc, 8, load);
  await prefetchLibrary(qc, 8, load);
  assert.deepEqual(calls, ["series:8", "override:8"]);
  assert.deepEqual(qc.getQueryData(queryKeys.librarySeries(8)), [rows[0]]);
  assert.deepEqual(qc.getQueryData(queryKeys.libraryOverride(8)), {
    libraryId: 8,
    priority: [],
    autoMatch: true,
  });

  // A Settle or mutation marks them stale, and the next prefetch reloads.
  await qc.invalidateQueries({ queryKey: queryKeys.librarySeries() });
  await prefetchLibrary(qc, 8, load);
  assert.deepEqual(calls, ["series:8", "override:8", "series:8"]);
  qc.clear();
});
