// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { UnifiedSearchPage } from "../../server/src/contracts/doujin.ts";
import type { UnifiedSort } from "../../server/src/contracts/doujinProviders/index.ts";
import { api } from "../src/lib/api.ts";
import { readDownloaderState } from "../src/pages/downloader/state.ts";
import {
  useUnifiedSearch,
  type UnifiedSearchValue,
} from "../src/pages/downloader/useUnifiedSearch.ts";

beforeEach(() => sessionStorage.clear());
afterEach(() => mock.restoreAll());

const page = (cursor: string | null): UnifiedSearchPage => ({
  items: [
    {
      entryId: `e-${cursor}`,
      primary: {
        source: "hitomi",
        galleryId: `g-${cursor}`,
        title: "Card",
        coverUrl: null,
        tags: [],
        artists: [],
        language: "english",
        pageCount: 1,
        url: null,
        uploadedAt: null,
      },
      variants: [],
    },
  ],
  updates: [],
  nextCursor: cursor,
  hasMore: cursor !== null,
  loadedUniqueCount: 1,
  providers: [],
});

/** The unified search endpoints, answering at once and recording requests. */
function stubServer() {
  const starts: { query: string; sort: UnifiedSort }[] = [];
  const continuations: { cursor?: string; sort?: UnifiedSort }[] = [];
  mock.method(
    api,
    "unifiedSearchStream",
    async (query: string, sort: UnifiedSort) => {
      starts.push({ query, sort });
      return page(`c-${starts.length}`);
    }
  );
  mock.method(
    api,
    "unifiedSearch",
    async (body: { cursor?: string; sort?: UnifiedSort }) => {
      continuations.push({ cursor: body.cursor, sort: body.sort });
      return page(null);
    }
  );
  return { starts, continuations };
}

function renderUnified() {
  // No garbage-collection timer: it would keep the test process alive.
  const client = new QueryClient({
    defaultOptions: { queries: { gcTime: Infinity } },
  });
  const latest: { current?: UnifiedSearchValue } = {};
  function Harness() {
    latest.current = useUnifiedSearch(true, null);
    return null;
  }
  const view = render(
    <QueryClientProvider client={client}>
      <Harness />
    </QueryClientProvider>
  );
  return {
    unmount: view.unmount,
    unified: () => {
      assert.ok(latest.current);
      return latest.current;
    },
  };
}

void test("All sources searches Newest until another sort is chosen", async () => {
  const server = stubServer();
  const { unified } = renderUnified();
  assert.equal(unified().sort, "default");

  act(() => unified().startSearch("artist:foo"));

  await waitFor(() =>
    assert.deepEqual(server.starts, [{ query: "artist:foo", sort: "default" }])
  );
});

void test("changing the sort re-runs the committed search from the first page and leaves the draft alone", async () => {
  const server = stubServer();
  const { unified } = renderUnified();
  act(() => unified().startSearch("artist:foo"));
  await waitFor(() => assert.equal(unified().cursor, "c-1"));
  act(() => unified().setDraft("artist:bar"));

  act(() => unified().setSort("popular-week"));

  await waitFor(() => assert.equal(server.starts.length, 2));
  assert.deepEqual(server.starts[1], {
    query: "artist:foo",
    sort: "popular-week",
  });
  await waitFor(() => assert.equal(unified().cursor, "c-2"));
  assert.equal(unified().sort, "popular-week");
  assert.equal(unified().committed, "artist:foo");
  assert.equal(unified().draft, "artist:bar", "the draft stays a draft");

  act(() => unified().loadMore());
  await waitFor(() =>
    assert.deepEqual(server.continuations, [
      { cursor: "c-2", sort: "popular-week" },
    ])
  );
});

void test("choosing a sort with only a draft runs nothing", async () => {
  const server = stubServer();
  const { unified } = renderUnified();
  act(() => unified().setDraft("artist:foo"));

  act(() => unified().setSort("popular-today"));

  assert.equal(unified().sort, "popular-today");
  assert.equal(unified().status, "idle");
  assert.deepEqual(server.starts, []);
});

void test("the chosen sort is remembered and the restored search uses it", async () => {
  const server = stubServer();
  const first = renderUnified();
  act(() => first.unified().startSearch("artist:foo"));
  await waitFor(() => assert.equal(first.unified().cursor, "c-1"));
  act(() => first.unified().setSort("popular-month"));
  await waitFor(() => assert.equal(server.starts.length, 2));
  first.unmount();

  assert.equal(readDownloaderState().unifiedSort, "popular-month");

  const again = renderUnified();
  assert.equal(again.unified().sort, "popular-month");
  await waitFor(() => assert.equal(server.starts.length, 3));
  assert.deepEqual(server.starts[2], {
    query: "artist:foo",
    sort: "popular-month",
  });
});
