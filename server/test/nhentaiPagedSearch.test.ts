/**
 * Paged nHentai artist searches over HTTP: `POST /api/doujin/search` reads
 * only the artist listing pages that cover the requested window, so a
 * prolific artist's first page never waits on the whole catalogue.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-nhentai-paged-")
);
const { initDb } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
const { nhentaiRateLimits } = await import("../src/downloader/nhentai.js");
initDb();

const ARTIST = { id: 7100, type: "artist", name: "prolific", slug: "prolific" };
const ENGLISH = {
  id: 7160,
  type: "language",
  name: "english",
  slug: "english",
};
/** Known only from /tags/ids, so a search row carrying it needs that lookup. */
const LATE_ARTIST = { id: 7999, type: "artist", name: "late", slug: "late" };
const LISTING_PAGES = 30;
const PER_PAGE = 100;

let listingPages: number[];
let searchRequests: number;
let tagRequests: number;

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

globalThis.fetch = (async (input: unknown) => {
  const url = new URL(String(input));
  if (url.pathname === "/api/v2/cdn")
    return json({
      image_servers: ["https://i1.nhentai.net"],
      thumb_servers: ["https://t1.nhentai.net"],
    });
  if (url.pathname === "/api/v2/tags/artist/prolific") return json(ARTIST);
  if (url.pathname === "/api/v2/tags/language/english") return json(ENGLISH);
  if (url.pathname === "/api/v2/tags/ids") {
    tagRequests++;
    return json([ARTIST, ENGLISH, LATE_ARTIST]);
  }
  if (url.pathname === "/api/v2/galleries/tagged") {
    const page = Number(url.searchParams.get("page"));
    listingPages.push(page);
    return json({
      result: Array.from({ length: PER_PAGE }, (_, i) => ({
        id: 700_000 + page * PER_PAGE + i,
        english_title: `Work ${page}-${i}`,
        thumbnail: `galleries/m${page}-${i}/thumb.webp`,
        num_pages: 20,
        tag_ids: [ARTIST.id, ENGLISH.id],
      })),
      num_pages: LISTING_PAGES,
      per_page: PER_PAGE,
      total: null,
    });
  }
  if (url.pathname === "/api/v2/search") {
    searchRequests++;
    if (url.searchParams.get("query")?.includes("late tags"))
      return json({
        result: [
          {
            id: 799_001,
            english_title: "Late Work",
            thumbnail: "galleries/late/thumb.webp",
            num_pages: 20,
            tag_ids: [ENGLISH.id, LATE_ARTIST.id],
          },
        ],
        num_pages: 1,
        per_page: 25,
        total: 1,
      });
    return json({ result: [], num_pages: 0, per_page: 25, total: 0 });
  }
  return new Response("{}", { status: 404 });
}) as typeof fetch;

beforeEach(() => {
  for (const cls of [
    "search",
    "listing",
    "gallery",
    "tags",
    "suggest",
  ] as const) {
    nhentaiRateLimits.intervalMs[cls] = 0;
    nhentaiRateLimits.anonIntervalMs[cls] = 0;
  }
  nhentaiRateLimits.backoffBaseMs = 1;
  nhentaiRateLimits.minAnyGapMs = 0;
  listingPages = [];
  searchRequests = 0;
  tagRequests = 0;
});

async function pagedSearch(offset: number, limit: number, sort: string) {
  const response = await api.request("/doujin/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      source: "nhentai",
      query: 'artist:"prolific"',
      sort,
      offset,
      limit,
    }),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as {
    items: Array<{ galleryId: string }>;
    total: number;
  };
}

test("page 1 of a prolific artist reads only the first listing page and still reports a further page", async () => {
  const page = await pagedSearch(0, 25, "popular");
  assert.deepEqual(listingPages, [1], "only the page covering 0–25 is read");
  assert.equal(page.items.length, 25);
  assert.equal(page.items[0].galleryId, String(700_000 + PER_PAGE));
  assert.ok(
    page.total > 25,
    `the pager offers a next page (total ${page.total})`
  );
  assert.equal(searchRequests, 0, "the artist listing answers, not search");
});

test("a later page reads only the listing pages up to its window", async () => {
  // A different sort keys a fresh artist listing.
  const page = await pagedSearch(150, 25, "popular-week");
  assert.deepEqual(listingPages, [1, 2], "offset 150–175 needs pages 1–2");
  assert.deepEqual(
    page.items.map((item) => item.galleryId),
    Array.from({ length: 25 }, (_, i) =>
      String(700_000 + 2 * PER_PAGE + 50 + i)
    )
  );
  assert.ok(
    page.total > 175,
    `the pager offers a next page (total ${page.total})`
  );

  const next = await pagedSearch(175, 25, "popular-week");
  assert.deepEqual(listingPages, [1, 2], "the next window reuses read pages");
  assert.equal(next.items.length, 25);
});

async function post(route: string, body: unknown): Promise<unknown> {
  const response = await api.request(route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

test("results can be shown before their tags are looked up, and are completed afterwards", async () => {
  type Row = {
    galleryId: string;
    title: string;
    artists: string[];
    tags: string[];
    detailsPending?: boolean;
  };
  const search = {
    source: "nhentai",
    query: "late tags",
    offset: 0,
    limit: 25,
    deferDetails: true,
  };

  const [early] = ((await post("/doujin/search", search)) as { items: Row[] })
    .items;
  assert.equal(tagRequests, 0, "the results don't wait for a tag lookup");
  assert.equal(early.title, "Late Work");
  assert.equal(early.detailsPending, true);
  assert.deepEqual([early.artists, early.tags], [[], []]);

  const details = (await post("/doujin/search/details", {
    source: "nhentai",
    galleryIds: [early.galleryId, "unknown"],
  })) as Row[];
  assert.equal(tagRequests, 1);
  assert.equal(details.length, 1, "an unknown gallery is left out");
  assert.deepEqual(details[0].artists, ["late"]);
  assert.equal(details[0].detailsPending, undefined);

  const [known] = ((await post("/doujin/search", search)) as { items: Row[] })
    .items;
  assert.deepEqual(known.artists, ["late"], "known tags need no second step");
  assert.equal(known.detailsPending, undefined);
});
