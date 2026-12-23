// oxlint-disable-next-line import/no-unassigned-import -- registers the DOM before React loads
import "./dom.ts";
import { mockPageApi } from "./pageApi.ts";
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import { act, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { UnifiedSearchPage } from "../../server/src/contracts/doujin.ts";
import { isRecord } from "../../server/src/contracts/guards.ts";
import { readDownloaderState } from "../src/pages/downloader/state.ts";
import { libraryMatches } from "../src/lib/api/downloads.ts";
import {
  editionFor,
  useUnifiedSearch,
  type UnifiedSearchValue,
} from "../src/pages/downloader/useUnifiedSearch.ts";

beforeEach(() => sessionStorage.clear());
const { serve } = mockPageApi();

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
  const starts: unknown[] = [];
  const continuations: unknown[] = [];
  serve("POST /api/doujin/search/unified", ({ body }) => {
    assert.ok(isRecord(body));
    if (body.cursor === undefined) {
      starts.push({ query: body.query, sort: body.sort });
      return page(`c-${starts.length}`);
    }
    continuations.push({ cursor: body.cursor, sort: body.sort });
    return page(null);
  });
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

void test("All sources sends each variant's matching evidence to the library check", async () => {
  const entry = page(null).items[0];
  entry.primary.tags = ["uncensored"];
  const alternate = {
    ...entry.primary,
    source: "nhentai" as const,
    galleryId: "2",
    titleAlt: "姉妹の物語",
    groups: ["Sample Circle"],
    language: null,
    pageCount: null,
    providerPosition: 1,
  };
  entry.variants = [{ ...entry.primary, providerPosition: 1 }, alternate];
  const check = serve("POST /api/downloads/library-matches", ({ body }) => {
    assert.ok(isRecord(body) && Array.isArray(body.items));
    const items: unknown[] = body.items;
    assert.ok(isRecord(items[0]) && isRecord(items[1]));
    assert.deepEqual(items[0].tags, ["uncensored"]);
    assert.equal(items[1].titleAlt, alternate.titleAlt);
    assert.deepEqual(items[1].groups, alternate.groups);
    assert.equal(items[1].language, null);
    assert.equal(items[1].pageCount, null);
    return { reports: [], warnings: [] };
  });
  await libraryMatches(editionFor(entry).items);
  assert.equal(check.mock.callCount(), 1);
});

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

void test("cards show before their tags, and loading more doesn't cut the tags off", async () => {
  const { items } = page("c-1");
  const [entry] = items;
  const pending = {
    ...entry,
    primary: { ...entry.primary, detailsPending: true },
  };
  let stream!: ReadableStreamDefaultController<Uint8Array>;
  const lines = new ReadableStream<Uint8Array>({
    start(controller) {
      stream = controller;
    },
  });
  const send = (event: unknown) =>
    stream.enqueue(new TextEncoder().encode(`${JSON.stringify(event)}\n`));
  serve("POST /api/doujin/search/unified", ({ body }) => {
    assert.ok(isRecord(body));
    if (body.cursor !== undefined) return page(null);
    return new Response(lines, {
      headers: { "Content-Type": "application/x-ndjson" },
    });
  });
  const { unified } = renderUnified();
  act(() => unified().startSearch("artist:foo"));
  send({ type: "page", page: { ...page("c-1"), items: [pending] } });
  await waitFor(() => assert.equal(unified().status, "idle"));
  assert.equal(
    editionFor(unified().entries[0]).primary.detailsPending,
    true,
    "the card is usable while its tags are on the way"
  );

  act(() => unified().loadMore());
  await waitFor(() => assert.equal(unified().entries.length, 2));

  send({
    type: "details",
    updates: [
      { ...entry, primary: { ...entry.primary, artists: ["Sample Artist"] } },
    ],
    removed: [],
    loadedUniqueCount: 2,
  });
  await waitFor(() =>
    assert.deepEqual(unified().entries[0].primary.artists, ["Sample Artist"])
  );
  assert.equal(unified().entries[0].primary.detailsPending, undefined);
  stream.close();
});

void test("cards stop waiting for tags when the stream breaks off", async () => {
  const [entry] = page("c-1").items;
  const pending = {
    ...entry,
    primary: { ...entry.primary, detailsPending: true },
  };
  const event = { type: "page", page: { ...page("c-1"), items: [pending] } };
  serve(
    "POST /api/doujin/search/unified",
    () =>
      new Response(`${JSON.stringify(event)}\n{"type":"det`, {
        headers: { "Content-Type": "application/x-ndjson" },
      })
  );
  const { unified } = renderUnified();
  act(() => unified().startSearch("artist:foo"));
  await waitFor(() => assert.equal(unified().entries.length, 1));
  await waitFor(() =>
    assert.equal(unified().entries[0].primary.detailsPending, false)
  );
  assert.equal(unified().error, null);
});
