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
const { nhentaiProvider, nhentaiRateLimits } =
  await import("../src/downloader/nhentai.js");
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
/** The gallery details asked for, in order. */
let detailRequests: number[];
/** Answers a gallery detail request in place of the usual detail. */
let detailAnswer: ((id: number) => Response) | null;

/** When a gallery was uploaded, in unix seconds: one hour per gallery ID,
 *  except that IDs from 820000 on went up ten times slower. */
const uploadSeconds = (id: number) =>
  1_700_000_000 +
  3600 * (id - 800_000) +
  (id >= 820_000 ? 32_400 * (id - 820_000) : 0);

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
  const detailId = /^\/api\/v2\/galleries\/(\d+)$/.exec(url.pathname)?.[1];
  if (detailId) {
    const id = Number(detailId);
    detailRequests.push(id);
    return (
      detailAnswer?.(id) ??
      json({
        media_id: id,
        title: { english: `Work ${id}` },
        num_pages: 1,
        tags: [],
        pages: [{ number: 1, path: `galleries/${id}/1.webp` }],
        upload_date: uploadSeconds(id),
      })
    );
  }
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
    // "newest from <id>": 25 galleries a page, ten IDs apart, newest first.
    const newest = /newest from (\d+)/.exec(
      url.searchParams.get("query") ?? ""
    )?.[1];
    if (newest) {
      const page = Number(url.searchParams.get("page"));
      return json({
        result: Array.from({ length: 25 }, (_, i) => ({
          id: Number(newest) - 10 * ((page - 1) * 25 + i),
          english_title: "Newest Work",
          num_pages: 20,
          tag_ids: [],
        })),
        num_pages: 4,
        per_page: 25,
        total: 100,
      });
    }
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
  detailRequests = [];
  detailAnswer = null;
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

// ---------------- upload date estimates ----------------

/** The gallery IDs of one page of a Newest search, which carries no dates. */
async function newestPage(from: number, page: number): Promise<string[]> {
  const result = await nhentaiProvider.searchPage!(
    `newest from ${from}`,
    (page - 1) * 25,
    25,
    "default"
  );
  assert.ok(result.items.every((row) => row.uploadedAt === undefined));
  return result.items.map((row) => row.galleryId);
}

const estimate = (
  galleryIds: string[],
  options?: { signal?: AbortSignal; waitBudgetMs?: number }
) => nhentaiProvider.estimateUploadTimes!(galleryIds, options);

test("upload dates are estimated between a page's first and last gallery, and known dates are reused", async () => {
  const first = await newestPage(810_000, 1);
  const estimates = await estimate(first);
  assert.deepEqual(detailRequests, [810_000, 809_760]);
  assert.equal(estimates.size, 25);
  assert.equal(estimates.get("810000"), uploadSeconds(810_000) * 1000);
  assert.equal(estimates.get("809900"), uploadSeconds(809_900) * 1000);
  assert.equal(estimates.get("809760"), uploadSeconds(809_760) * 1000);

  detailRequests = [];
  const next = await estimate(await newestPage(810_000, 2));
  assert.deepEqual(
    detailRequests,
    [809_510],
    "the previous page's last gallery already covers the next page's start"
  );
  assert.equal(next.get("809750"), uploadSeconds(809_750) * 1000);

  detailRequests = [];
  await estimate(first);
  assert.deepEqual(detailRequests, [], "a repeated page needs no lookup");
});

test("a gallery opened earlier counts as a known date", async () => {
  await nhentaiProvider.getGallery("815000");
  detailRequests = [];
  await estimate(await newestPage(815_000, 1));
  assert.deepEqual(detailRequests, [814_760]);
});

test("a known date far from the page does not stand in for its own ends", async () => {
  await nhentaiProvider.getGallery("825000");
  await nhentaiProvider.getGallery("819000");
  detailRequests = [];
  const estimates = await estimate(await newestPage(822_000, 1));
  assert.deepEqual(detailRequests, [822_000, 821_760]);
  assert.equal(estimates.get("821900"), uploadSeconds(821_900) * 1000);
});

test("a date lookup nHentai refuses gives no estimates and is not repeated", async () => {
  for (const status of [404, 429, 500]) {
    detailRequests = [];
    detailAnswer = () => new Response("{}", { status });
    const estimates = await estimate(await newestPage(830_000, 1));
    assert.equal(estimates.size, 0);
    assert.deepEqual(detailRequests, [830_000], `HTTP ${status}`);
  }
});

test("no date lookup is sent when it could not finish in the caller's time", async () => {
  await nhentaiProvider.getGallery("839000");
  detailRequests = [];
  nhentaiRateLimits.intervalMs.gallery = 60_000;
  const estimates = await estimate(await newestPage(840_000, 1), {
    waitBudgetMs: 5_000,
  });
  assert.equal(estimates.size, 0);
  assert.deepEqual(detailRequests, []);
});

test("a refused date lookup slows the lookups after it", async () => {
  detailAnswer = () => new Response("{}", { status: 429 });
  const page = await newestPage(850_000, 1);
  await estimate(page);
  assert.equal(detailRequests.length, 1);
  // At its usual pace the pair would fit: one interval's wait, then another.
  nhentaiRateLimits.intervalMs.gallery = 1_000;
  await estimate(page, { waitBudgetMs: 2_500 });
  assert.equal(detailRequests.length, 1, "there is no time left for it");
});
