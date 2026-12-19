import { resolveGallerySelection } from "../src/pages/downloader/useGallerySelection.js";
import type { DoujinSearchResult } from "../src/lib/api/doujin.js";
import assert from "node:assert/strict";
import { test } from "node:test";
import { gallerySearchReducer } from "../src/pages/downloader/searchState.js";
import {
  SOURCE_COLORS,
  SOURCE_LABELS,
  SOURCE_OPTIONS,
} from "../src/pages/downloader/state.js";
import { sourceDisplayName } from "../src/lib/utils.js";
const initial = {
  source: "hitomi",
  query: "draft",
  searchKey: "committed",
  sort: "default",
} as const;
test("editing a search draft preserves the committed query until submit", () => {
  const draft = gallerySearchReducer(initial, {
    type: "input",
    query: "new draft",
  });
  assert.equal(draft.searchKey, "committed");
  assert.equal(
    gallerySearchReducer(draft, { type: "commit", query: " new draft " })
      .searchKey,
    "new draft"
  );
});
test("provider translation and deep links replace all search fields atomically", () => {
  const state = {
    source: "nhentai",
    query: "translated",
    searchKey: null,
    sort: "popular",
  } as const;
  assert.equal(
    gallerySearchReducer(initial, { type: "replace", state }),
    state
  );
});

test("a restored search whose sort the provider no longer offers falls back to Newest", () => {
  // Hitomi never offered `popular` (it duplicates "Popular — this year"), and
  // nHentai has no publication-date order.
  for (const state of [
    { source: "hitomi", query: "q", searchKey: "q", sort: "popular" },
    { source: "nhentai", query: "q", searchKey: "q", sort: "date-published" },
    { source: "ehentai", query: "q", searchKey: "q", sort: "popular-week" },
    { source: "hitomi", query: "q", searchKey: "q", sort: "stale-value" },
  ] as const) {
    const restored = gallerySearchReducer(initial, {
      type: "replace",
      state: state as never,
    });
    assert.equal(restored.sort, "default", `${state.source} ${state.sort}`);
    assert.equal(restored.query, "q");
  }
  assert.equal(
    gallerySearchReducer(
      { ...initial, source: "nhentai" },
      { type: "sort", sort: "random" }
    ).sort,
    "default"
  );
});

test("nHentai offers its monthly ranking and Hitomi keeps its own", () => {
  for (const source of ["nhentai", "hitomi"] as const)
    assert.equal(
      gallerySearchReducer(
        { ...initial, source },
        { type: "sort", sort: "popular-month" }
      ).sort,
      "popular-month"
    );
});

test("every page names and colours a Doujin Provider the same way", () => {
  const expected = {
    hitomi: ["Hitomi.la", "#ff5722"],
    nhentai: ["nHentai", "#e91e63"],
    ehentai: ["E-Hentai", "#00a1d6"],
  } as const;
  assert.deepEqual(
    SOURCE_OPTIONS.map((option) => [option.id, option.label]),
    Object.entries(expected).map(([id, [label]]) => [id, label])
  );
  for (const [id, [label, color]] of Object.entries(expected)) {
    const source = id as keyof typeof expected;
    assert.equal(SOURCE_LABELS[source], label);
    assert.equal(sourceDisplayName(source), label);
    assert.equal(SOURCE_COLORS[source], color);
  }
  assert.equal(sourceDisplayName("library"), "Library");
  assert.equal(sourceDisplayName("unknown"), "unknown");
  assert.equal(sourceDisplayName("constructor"), "constructor");
});

test("selection keeps click order across pages and retains discovery identity", () => {
  const a: DoujinSearchResult = {
    source: "hitomi",
    galleryId: "a",
    title: "First",
    artists: [],
    tags: [],
  };
  const b: DoujinSearchResult = { ...a, galleryId: "b", title: "Second" };
  const chosen = new Map([
    ["hitomi:b", b],
    ["hitomi:a", a],
  ]);
  const richer = { ...a, artists: ["Artist"] };
  const resolved = resolveGallerySelection(
    chosen,
    [richer],
    [],
    new Set(["hitomi:b"])
  );
  assert.deepEqual(
    resolved.items.map((item) => item.galleryId),
    ["b", "a"]
  );
  assert.deepEqual(resolved.items[1].artists, ["Artist"]);
  assert.deepEqual(resolved.reviewable, [b]);
});

test("an empty selection does not read search results or discoveries", () => {
  const untouched = new Proxy<DoujinSearchResult[]>([], {
    get() {
      assert.fail("An empty selection should not read the gallery lists");
    },
  });

  assert.deepEqual(
    resolveGallerySelection(new Map(), untouched, untouched, new Set()),
    { items: [], reviewable: [] }
  );
});
