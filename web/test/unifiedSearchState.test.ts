import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import {
  initialUnifiedState,
  reducer,
  saveUnifiedSnapshot,
} from "../src/pages/downloader/useUnifiedSearch.js";

type State = Parameters<typeof reducer>[0];

const idle: State = {
  draft: 'artist:"mana"',
  committed: null,
  sort: "default",
  status: "idle",
  entries: [],
  cursor: null,
  hasMore: false,
  loadedUniqueCount: 0,
  totalUnique: null,
  providers: [],
  error: null,
  retrying: null,
};

test("an aborted search that nothing replaced returns to idle instead of loading forever", () => {
  const searching = reducer(idle, { type: "start", query: 'artist:"mana"' });
  assert.equal(searching.status, "searching");
  const cancelled = reducer(searching, { type: "cancel" });
  assert.equal(cancelled.status, "idle");
  assert.equal(
    cancelled.committed,
    'artist:"mana"',
    "the query is kept so the restored search can start again"
  );
  assert.equal(cancelled.error, null);
});

test("cancelling a retry or load-more keeps the delivered results", () => {
  const loaded = {
    ...idle,
    committed: "x",
    entries: [{ entryId: "e1" } as State["entries"][number]],
    cursor: "c1",
    hasMore: true,
  };
  const retrying = reducer(loaded, { type: "retry", source: "nhentai" });
  const cancelled = reducer(retrying, { type: "cancel" });
  assert.equal(cancelled.status, "idle");
  assert.equal(cancelled.retrying, null);
  assert.equal(cancelled.entries.length, 1);
  assert.equal(cancelled.cursor, "c1");
});

type Entry = State["entries"][number];
const card = (entryId: string, sources: string[]): Entry => ({
  entryId,
  primary: { source: sources[0] } as Entry["primary"],
  variants: sources.map((source, i) => ({
    source,
    galleryId: `${entryId}-${i}`,
  })) as Entry["variants"],
});
const providers = (nhentai: "searching" | "success") =>
  [
    { source: "hitomi", status: "success", retryable: false },
    { source: "nhentai", status: nhentai, retryable: false },
  ] as State["providers"];

test("a retried source's catch-up cards follow the cards already shown, in the same search", () => {
  const loaded = {
    ...idle,
    committed: "x",
    entries: [card("e1", ["hitomi"]), card("e2", ["hitomi"])],
    cursor: "c1",
    hasMore: true,
  };
  const retrying = reducer(loaded, { type: "retry", source: "nhentai" });
  assert.deepEqual(
    retrying.entries,
    loaded.entries,
    "the cards stay shown while the retry runs"
  );
  const caughtUp = reducer(retrying, {
    type: "page",
    items: [card("e3", ["nhentai"]), card("e4", ["nhentai"])],
    updates: [],
    cursor: "c2",
    hasMore: true,
    loadedUniqueCount: 4,
    totalUnique: null,
    providers: providers("success"),
  });
  assert.deepEqual(
    caughtUp.entries.map((e) => e.entryId),
    ["e1", "e2", "e3", "e4"]
  );
  assert.equal(caughtUp.committed, "x", "the search was not started again");
  assert.equal(caughtUp.cursor, "c2");
  assert.equal(caughtUp.retrying, null);
});

test("streamed provider results appear while the search keeps running, and the final page does not duplicate them", () => {
  const searching = reducer(idle, { type: "start", query: "x" });
  const hitomi = reducer(searching, {
    type: "progress",
    items: [card("e1", ["hitomi"]), card("e2", ["hitomi"])],
    updates: [],
    loadedUniqueCount: 2,
    providers: providers("searching"),
  });
  assert.equal(hitomi.status, "searching", "still searching the other sources");
  assert.deepEqual(
    hitomi.entries.map((e) => e.entryId),
    ["e1", "e2"]
  );
  assert.equal(hitomi.providers[1].status, "searching");

  const grown = card("e1", ["hitomi", "nhentai"]);
  const nhentai = reducer(hitomi, {
    type: "progress",
    items: [card("e3", ["nhentai"])],
    updates: [grown],
    loadedUniqueCount: 3,
    providers: providers("success"),
  });
  assert.deepEqual(
    nhentai.entries.map((e) => e.entryId),
    ["e1", "e2", "e3"]
  );
  assert.equal(
    nhentai.entries[0].variants.length,
    2,
    "a matching edition joins the card already shown"
  );

  const done = reducer(nhentai, {
    type: "page",
    items: [
      grown,
      card("e2", ["hitomi"]),
      card("e3", ["nhentai"]),
      card("e4", ["hitomi"]),
    ],
    updates: [],
    cursor: "c1",
    hasMore: true,
    loadedUniqueCount: 4,
    totalUnique: null,
    providers: providers("success"),
  });
  assert.equal(done.status, "idle");
  assert.deepEqual(
    done.entries.map((e) => e.entryId),
    ["e1", "e2", "e3", "e4"],
    "cards keep their place; only new ones are appended"
  );
  assert.equal(done.entries[0].variants.length, 2);
});

test("late progress from a finished or replaced search is ignored", () => {
  const settled = {
    ...idle,
    committed: "x",
    entries: [card("e1", ["hitomi"])],
  };
  const after = reducer(settled, {
    type: "progress",
    items: [card("e9", ["nhentai"])],
    updates: [],
    loadedUniqueCount: 9,
    providers: [],
  });
  assert.equal(after, settled);
});

// ---------------- Back navigation: page-1 snapshots ----------------

const searchedAt = Date.parse("2026-12-06T12:00:00Z");
const page1 = {
  ...idle,
  draft: "x",
  committed: "x",
  entries: [card("e1", ["hitomi", "nhentai"]), card("e2", ["hitomi"])],
  cursor: "c1",
  hasMore: true,
  loadedUniqueCount: 2,
  providers: providers("success"),
};

test("returning to a search finished moments ago shows its page-1 cards without searching again", () => {
  const queryClient = new QueryClient();
  saveUnifiedSnapshot(queryClient, page1, searchedAt);

  const restored = initialUnifiedState(
    queryClient,
    { draft: "x", committed: "x" },
    searchedAt + 60_000
  );
  assert.equal(restored.status, "idle");
  assert.equal(restored.committed, "x");
  assert.equal(restored.draft, "x");
  assert.deepEqual(
    restored.entries.map((e) => e.entryId),
    ["e1", "e2"]
  );
  assert.equal(restored.entries[0].variants.length, 2);
  assert.equal(restored.cursor, "c1", "later pages continue the session");
  assert.equal(restored.hasMore, true);
  assert.equal(restored.loadedUniqueCount, 2);
  assert.deepEqual(restored.providers, page1.providers);
  assert.equal(restored.error, null);
});

test("a different query or an old snapshot starts a fresh search", () => {
  const queryClient = new QueryClient();
  saveUnifiedSnapshot(queryClient, page1, searchedAt);

  const other = initialUnifiedState(
    queryClient,
    { draft: "y", committed: "y" },
    searchedAt + 60_000
  );
  assert.equal(other.committed, "y");
  assert.deepEqual(other.entries, [], "nothing to show: the hook searches");
  assert.equal(other.cursor, null);

  const old = initialUnifiedState(
    queryClient,
    { draft: "x", committed: "x" },
    searchedAt + 10 * 60_000
  );
  assert.equal(old.committed, "x");
  assert.deepEqual(old.entries, []);
  assert.equal(old.cursor, null);
});

test("Back restores a page 1 only under the sort it was searched with", () => {
  const queryClient = new QueryClient();
  saveUnifiedSnapshot(
    queryClient,
    { ...page1, sort: "popular-week" },
    searchedAt
  );

  const newest = initialUnifiedState(
    queryClient,
    { draft: "x", committed: "x", sort: "default" },
    searchedAt + 1_000
  );
  assert.deepEqual(newest.entries, [], "another sort searches again");
  assert.equal(newest.cursor, null);

  const popular = initialUnifiedState(
    queryClient,
    { draft: "x", committed: "x", sort: "popular-week" },
    searchedAt + 1_000
  );
  assert.equal(popular.sort, "popular-week");
  assert.equal(popular.cursor, "c1");
});

test("a new search or a cleared one keeps the chosen sort", () => {
  const popular = reducer(idle, { type: "sort", sort: "popular-today" });
  const searching = reducer(popular, { type: "start", query: "x" });
  assert.equal(searching.sort, "popular-today");
  assert.equal(reducer(searching, { type: "clear" }).sort, "popular-today");
});

test("a search still running or one that failed is not kept for Back", () => {
  const queryClient = new QueryClient();
  saveUnifiedSnapshot(
    queryClient,
    { ...page1, status: "searching" },
    searchedAt
  );
  saveUnifiedSnapshot(
    queryClient,
    {
      ...page1,
      committed: "y",
      entries: [],
      error: { message: "boom", kind: "session" },
    },
    searchedAt
  );
  for (const q of ["x", "y"]) {
    const state = initialUnifiedState(
      queryClient,
      { draft: q, committed: q },
      searchedAt + 1_000
    );
    assert.deepEqual(state.entries, []);
    assert.equal(state.error, null);
  }
});

test("late details complete a card in place and drop the card that joined another", () => {
  const loaded = {
    ...idle,
    committed: "x",
    entries: [
      card("e1", ["hitomi"]),
      card("e2", ["nhentai"]),
      card("e3", ["nhentai"]),
    ],
    loadedUniqueCount: 3,
    totalUnique: 3,
  };
  const joined = card("e1", ["hitomi", "nhentai"]);
  const completed = card("e3", ["nhentai"]);
  const after = reducer(loaded, {
    type: "details",
    updates: [joined, completed],
    removed: ["e2"],
    loadedUniqueCount: 2,
  });
  assert.deepEqual(after.entries, [joined, completed]);
  assert.equal(after.loadedUniqueCount, 2);
  assert.equal(after.totalUnique, 2);
});
