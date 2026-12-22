// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
  FollowingFeedOptions,
  WatchedGalleryFeed,
  WatchedNewGallery,
} from "../../server/src/contracts/following.ts";
import {
  useWatchedFeed,
  type WatchedFeedValue,
} from "../src/pages/downloader/useWatchedFeed.ts";

const { serve } = mockPageApi();

const PAGE_SIZE = 12;

function find(index: number): WatchedNewGallery {
  return {
    source: "hitomi",
    galleryId: String(index),
    title: `Find ${index}`,
    query: "artist:fixture",
    watchLabel: "artist:fixture",
    watchRemoved: false,
    foundAt: "2026-12-01T00:00:00Z",
    searchId: 1,
    artists: [],
    reviewedAt: null,
  };
}

function feedPage(options: FollowingFeedOptions, total: number) {
  const offset = options.offset ?? 0;
  const count = Math.max(0, Math.min(PAGE_SIZE, total - offset));
  return {
    items: Array.from({ length: count }, (_, i) => find(offset + i)),
    total,
    inboxCount: total,
    historyCount: total,
    betterEditionCount: 0,
    watches: [
      {
        id: 1,
        query: "artist:fixture",
        source: "hitomi",
        watchLabel: "artist:fixture",
        folderId: null,
        removed: false,
      },
    ],
  } satisfies WatchedGalleryFeed;
}

/** A feed endpoint whose responses the test releases by hand. */
function controlledFeed(total: number) {
  const requests: { options: FollowingFeedOptions; release: () => void }[] = [];
  serve("GET /api/watched-search-folders", () => []);
  serve("GET /api/watched-searches/feed", ({ url }) => {
    const view = url.searchParams.get("view");
    assert.ok(view === "history" || view === "inbox");
    const options = {
      view,
      offset: Number(url.searchParams.get("offset")),
    } satisfies FollowingFeedOptions;
    return new Promise<WatchedGalleryFeed>((resolve) => {
      requests.push({
        options,
        release: () => resolve(feedPage(options, total)),
      });
    });
  });
  return {
    requests,
    offsets: () => requests.map((request) => request.options.offset),
    async releaseAll() {
      await act(async () => {
        for (const request of requests.splice(0)) request.release();
      });
    },
  };
}

function renderFeed() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: Infinity } },
  });
  const latest: { current?: WatchedFeedValue; renders: number } = {
    renders: 0,
  };
  function Harness() {
    const feed = useWatchedFeed("watched", () => undefined);
    latest.current = feed;
    latest.renders++;
    return null;
  }
  render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>
  );
  return {
    latest,
    feed: () => {
      assert.ok(latest.current);
      return latest.current;
    },
  };
}

const titles = (feed: WatchedFeedValue) =>
  feed.feedPageItems.map((item) => item.title);

void test("changing a filter keeps the current finds until the new ones arrive", async () => {
  const server = controlledFeed(30);
  const { feed } = renderFeed();
  await waitFor(() => assert.equal(server.requests.length, 1));
  await server.releaseAll();
  await waitFor(() => assert.equal(titles(feed())[0], "Find 0"));

  act(() => feed().setFeedView("history"));

  await waitFor(() =>
    assert.ok(server.requests.some((r) => r.options.view === "history"))
  );
  assert.equal(titles(feed())[0], "Find 0");
  assert.equal(feed().feedLoading, true);
});

void test("the next page is fetched ahead, so stepping to it shows finds at once", async () => {
  const server = controlledFeed(30);
  const { feed } = renderFeed();
  await waitFor(() => assert.deepEqual(server.offsets(), [0]));
  await server.releaseAll();
  await waitFor(() => assert.deepEqual(server.offsets(), [PAGE_SIZE]));
  await server.releaseAll();

  act(() => feed().setFeedPage(2));

  assert.equal(titles(feed())[0], `Find ${PAGE_SIZE}`);
  assert.equal(feed().feedLoading, false);
  // And page 2 warms page 3 in turn, but the last page warms nothing.
  await waitFor(() => assert.deepEqual(server.offsets(), [PAGE_SIZE * 2]));
  await server.releaseAll();
  act(() => feed().setFeedPage(3));
  assert.equal(titles(feed())[0], `Find ${PAGE_SIZE * 2}`);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(server.offsets(), []);
});

void test("a new page of finds renders once and keeps earlier finds reviewable", async () => {
  const server = controlledFeed(30);
  const { feed, latest } = renderFeed();
  await waitFor(() => assert.deepEqual(server.offsets(), [0]));
  await server.releaseAll();
  await waitFor(() => assert.deepEqual(server.offsets(), [PAGE_SIZE]));
  await server.releaseAll();

  const before = latest.renders;
  act(() => feed().setFeedPage(2));

  assert.equal(latest.renders - before, 1);
  assert.equal(titles(feed())[0], `Find ${PAGE_SIZE}`);
  // A selection made on page 1 can still be dismissed from page 2.
  assert.ok(feed().knownDiscoveries.has("hitomi:0"));
  assert.ok(feed().knownDiscoveries.has(`hitomi:${PAGE_SIZE}`));
});
