// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  RecommendationItem,
  RecommendationSet,
} from "../src/lib/api/recommendations.ts";
import { RecommendationsSection } from "../src/pages/home/RecommendationsSection.tsx";
import { RecommendationsTab } from "../src/pages/downloader/RecommendationsTab.tsx";
import {
  useRecommendations,
  type RecommendationsValue,
} from "../src/pages/downloader/useRecommendations.ts";

const NO_KEYS: ReadonlySet<string> = new Set();
const noop = () => undefined;

const { serve } = mockPageApi();
const clients: QueryClient[] = [];
afterEach(() => {
  for (const client of clients.splice(0)) client.clear();
});
function queryClient() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(qc);
  return qc;
}

/** A pick that counts how often its card reads the title, i.e. renders. */
function countedPick(id: string) {
  const counter = { reads: 0 };
  const item: RecommendationItem = {
    source: "nhentai",
    galleryId: id,
    get title() {
      counter.reads += 1;
      return `Gallery ${id}`;
    },
    tags: [],
    artists: [],
    reasons: [],
  };
  return { item, counter };
}

const a = countedPick("a"),
  b = countedPick("b");
const items = [a.item, b.item];

/** A request the test settles by hand. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

const library = (name: string) =>
  screen.getByRole<HTMLButtonElement>("button", { name });
const tune = (id: string) =>
  screen.getByRole<HTMLButtonElement>("button", {
    name: `Tune recommendations for Gallery ${id}`,
  });

function section(
  qc: QueryClient,
  feedbackPendingKeys: ReadonlySet<string>,
  refreshing = false
) {
  return (
    <QueryClientProvider client={qc}>
      <MemoryRouter>
        <RecommendationsSection
          popular={false}
          items={items}
          loading={false}
          empty={false}
          failed={false}
          errorMessage={undefined}
          onRetry={noop}
          refreshing={refreshing}
          onRefresh={noop}
          first={false}
          dismissed={[]}
          undoHidden={false}
          onUndo={noop}
          onHideUndo={noop}
          feedbackPendingKeys={feedbackPendingKeys}
          onFeedback={noop}
          ownershipFor={() => "available"}
          pendingKeys={NO_KEYS}
          setupStatus="ready"
          onOpen={noop}
          onDownload={noop}
        />
      </MemoryRouter>
    </QueryClientProvider>
  );
}

void test("on Home, acting on one card leaves the other cards usable and unrendered", () => {
  const qc = queryClient();
  const view = render(section(qc, NO_KEYS));
  const readsBefore = b.counter.reads;

  view.rerender(section(qc, new Set(["nhentai:a"])));

  assert.equal(tune("a").disabled, true);
  assert.equal(tune("b").disabled, false);
  assert.equal(b.counter.reads, readsBefore, "card b did not re-render");
});

void test("on Home, a refresh disables every card's actions", () => {
  render(section(queryClient(), NO_KEYS, true));
  assert.equal(tune("a").disabled, true);
  assert.equal(tune("b").disabled, true);
});

const picks: RecommendationSet = {
  date: "2026-12-06",
  generatedAt: "2026-12-06T08:00:00Z",
  mode: "library",
  profile: { artists: [], tags: [], series: [], language: null },
  items,
  repeatedCount: 0,
  degradedReason: null,
  ownedKeys: [],
  dismissedKeys: [],
};

/** Discover's For you tab on the real recommendation state. */
function renderDiscoverTab(libraries: { id: number; name: string }[] = []) {
  const qc = queryClient();
  qc.setQueryData(["recommendations"], picks);
  serve("GET /api/recommendations/feedback", async () => ({
    liked: [],
    mutedArtists: [],
    mutedTags: [],
  }));
  serve("GET /api/recommendations/libraries", async () => libraries);
  serve("GET /api/recommendations/settings", async () => ({
    excludedLibraryIds: [],
  }));
  const current: { value?: RecommendationsValue } = {};
  function DiscoverTab() {
    const recommendations = useRecommendations("recommend");
    current.value = recommendations;
    return (
      <RecommendationsTab
        recommendations={recommendations}
        onOpen={noop}
        onDownload={noop}
        downloadStatus="ready"
        startingKeys={NO_KEYS}
        ownershipFor={() => ({ type: "available" })}
        selectMode={false}
        onToggleSelectMode={noop}
        selectedKeys={NO_KEYS}
        onToggleSelect={noop}
        selectionActions={{
          items: [],
          onMerge: noop,
          onMergeInto: noop,
          onRemove: noop,
          onClear: noop,
          onCancel: noop,
        }}
        showSelection={false}
      />
    );
  }
  render(
    <QueryClientProvider client={qc}>
      <DiscoverTab />
    </QueryClientProvider>
  );
  return () => {
    assert.ok(current.value);
    return current.value;
  };
}

void test("on Discover, acting on one card leaves the other cards usable and unrendered", async () => {
  const request = deferred<{
    feedback: { liked: []; mutedArtists: []; mutedTags: [] };
    recommendations: RecommendationSet;
  }>();
  serve("POST /api/recommendations/feedback", () => request.promise);
  const recommendations = renderDiscoverTab();
  const readsBefore = b.counter.reads;

  act(
    () =>
      void recommendations().updateFeedback({
        action: "like",
        source: "nhentai",
        galleryId: "a",
      })
  );

  assert.equal(tune("a").disabled, true);
  assert.equal(tune("b").disabled, false);
  assert.equal(b.counter.reads, readsBefore, "card b did not re-render");
  await act(async () =>
    request.resolve({
      feedback: { liked: [], mutedArtists: [], mutedTags: [] },
      recommendations: picks,
    })
  );
  assert.equal(tune("a").disabled, false);
});

void test("on Discover, a refresh disables every card's actions", async () => {
  const request = deferred<RecommendationSet>();
  serve("POST /api/recommendations/refresh", () => request.promise);
  const recommendations = renderDiscoverTab();

  act(() => void recommendations().doRefreshRecs());

  assert.equal(tune("a").disabled, true);
  assert.equal(tune("b").disabled, true);
  await act(async () => request.resolve(picks));
  assert.equal(tune("b").disabled, false);
});

void test("on Discover, toggling a library holds only that library, not the cards", async () => {
  const save = deferred<{ excludedLibraryIds: number[] }>();
  serve("POST /api/recommendations/settings", () => save.promise);
  renderDiscoverTab([
    { id: 1, name: "Manga" },
    { id: 2, name: "Doujinshi" },
  ]);
  await screen.findByRole("button", { name: "Manga" });
  await act(async () => undefined);
  const readsBefore = b.counter.reads;

  act(() => library("Manga").click());

  assert.equal(library("Manga").getAttribute("aria-pressed"), "false");
  assert.equal(library("Manga").disabled, true);
  assert.equal(library("Doujinshi").disabled, false);
  assert.equal(tune("a").disabled, false);
  assert.equal(tune("b").disabled, false);
  assert.equal(b.counter.reads, readsBefore, "card b did not re-render");
  await act(async () => save.resolve({ excludedLibraryIds: [1] }));
  assert.equal(library("Manga").disabled, false);
  assert.equal(library("Manga").getAttribute("aria-pressed"), "false");
});
