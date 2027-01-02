import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { after, afterEach, beforeEach, describe, test } from "node:test";
import { sendJson } from "./helpers/json.js";

const { initDb } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
const { nhentaiProvider, nhentaiRateLimits } =
  await import("../src/downloader/nhentai.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings } =
  await import("../src/services/settings.js");
const { ImagesGoneError, ImagesRefusedError, SuggestionsSkipped } =
  await import("../src/downloader/types.js");
const { addWatchedSearch, checkWatchedSearches, listWatchedSearches } =
  await import("../src/services/watchedSearches.js");

initDb();

type FetchHandler = (
  url: string,
  init: RequestInit | undefined
) => Response | Promise<Response>;

let requests: Array<{ url: string; init: RequestInit | undefined }>;
let handler: FetchHandler;

const originalFetch = globalThis.fetch;
globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  requests.push({ url, init });
  return handler(url, init);
}) as typeof fetch;

after(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  // Keep the tests fast: collapse the client-side throttle intervals.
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
  delete process.env.NHENTAI_API_KEY;
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER });
  requests = [];
  handler = () => new Response("{}", { status: 404 });
});

afterEach(() => {
  delete process.env.NHENTAI_API_KEY;
});

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const CDN = {
  image_servers: [
    "https://i1.nhentai.net",
    "https://i2.nhentai.net",
    "https://i3.nhentai.net",
  ],
  thumb_servers: ["https://t1.nhentai.net"],
};

/** A tag as nHentai's API describes it. */
const apiTag = (id: number, type: string, name: string, count = 1) => {
  const slug = name.replaceAll(" ", "-");
  return { id, type, name, slug, url: `/${type}/${slug}/`, count };
};

/** An empty search result for every search. */
function answerNothing(): void {
  handler = (url) =>
    url.includes("/api/v2/search")
      ? jsonResponse({ result: [], num_pages: 0, total: 0 })
      : jsonResponse(CDN);
}

/** The queries sent to nHentai's search, in order. */
const sentQueries = () =>
  requests
    .filter(({ url }) => url.includes("/api/v2/search"))
    .map(({ url }) => new URL(url).searchParams.get("query") ?? "");

const TAGS_BY_ID: Record<number, ReturnType<typeof apiTag>> = {
  10: apiTag(10, "artist", "artist a", 5),
  20: apiTag(20, "tag", "tag x", 6),
  30: apiTag(30, "parody", "parody p", 7),
  40: apiTag(40, "group", "circle c", 8),
  50: apiTag(50, "character", "char ch", 9),
  60: apiTag(60, "language", "english", 10),
  70: apiTag(70, "tag", "tag y", 11),
};

function searchPayload(): unknown {
  return {
    result: [
      {
        id: 123,
        media_id: "m123",
        english_title: "Some Title",
        japanese_title: "日本語タイトル",
        thumbnail: "galleries/m123/thumb.webp",
        num_pages: 12,
        tag_ids: [10, 20, 30, 40, 50, 60, 70],
      },
    ],
    num_pages: 1,
    per_page: 25,
    total: 1,
  };
}

function galleryDetailPayload(): unknown {
  return {
    id: 123,
    media_id: "m123",
    title: {
      english: "Some Title",
      japanese: "日本語タイトル",
      pretty: "Pretty Title",
    },
    cover: { path: "galleries/m123/cover.webp" },
    thumbnail: { path: "galleries/m123/thumb.webp" },
    num_pages: 1,
    upload_date: 1700000000,
    tags: Object.values(TAGS_BY_ID),
    pages: [
      {
        number: 1,
        path: "galleries/m123/1.jpg",
        thumbnail: "galleries/m123/1t.jpg",
        width: 100,
        height: 100,
      },
    ],
  };
}

test("search rows carry tag/artist/series/group/character/language metadata resolved from tag_ids", async () => {
  const tagIdsUrls: string[] = [];
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    if (url.includes("/api/v2/search")) return jsonResponse(searchPayload());
    if (url.includes("/api/v2/tags/ids")) {
      tagIdsUrls.push(url);
      const ids = new URL(url).searchParams.get("ids")!.split(",").map(Number);
      return jsonResponse(ids.map((id) => TAGS_BY_ID[id]).filter(Boolean));
    }
    return jsonResponse({}, 404);
  };

  const rows = await nhentaiProvider.search("some query");
  assert.equal(rows.length, 1);
  const row = rows[0] as (typeof rows)[0] & {
    tagNamespaces?: (string | undefined)[];
    series?: string;
    parodies?: string[];
    groups?: string[];
    characters?: string[];
  };

  assert.equal(row.galleryId, "123");
  assert.equal(row.title, "Some Title");
  assert.equal(row.titleAlt, "日本語タイトル");
  assert.equal(row.pageCount, 12);
  assert.equal(
    row.coverUrl,
    "https://t1.nhentai.net/galleries/m123/cover.webp",
    "search cards use the larger dedicated cover"
  );
  assert.equal(row.url, "https://nhentai.net/g/123/");

  // Tags in tag_ids order, with the parallel namespace array.
  assert.deepEqual(row.tags, [
    "artist a",
    "tag x",
    "parody p",
    "circle c",
    "char ch",
    "english",
    "tag y",
  ]);
  assert.deepEqual(row.tagNamespaces, [
    "artist",
    "tag",
    "parody",
    "group",
    "character",
    "language",
    "tag",
  ]);
  assert.deepEqual(row.artists, ["artist a"]);
  assert.deepEqual(row.parodies, ["parody p"]);
  assert.equal(row.series, "parody p");
  assert.deepEqual(row.groups, ["circle c"]);
  assert.deepEqual(row.characters, ["char ch"]);
  assert.equal(row.language, "English");

  // All ids of the page were batch-resolved in one /tags/ids call.
  assert.equal(tagIdsUrls.length, 1);
  assert.ok(tagIdsUrls[0].includes("ids=10,20,30,40,50,60,70"));
});

for (const edition of ["uncensored", "censored"])
  test(`search rows and gallery details keep the ${edition} tag of a gallery with more than 40 tags`, async () => {
    // Tags are remembered by id, so each edition has ids of its own.
    const firstId = edition === "uncensored" ? 8_000 : 8_100;
    const tags = [
      ...Array.from({ length: 45 }, (_, index) =>
        apiTag(firstId + index, "tag", `tag ${index + 1}`)
      ),
      apiTag(firstId + 45, "character", "censored"),
      apiTag(firstId + 46, "tag", edition),
      apiTag(firstId + 47, "tag", "last tag"),
    ];
    handler = (url) => {
      if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
      if (url.includes("/api/v2/tags/ids")) return jsonResponse(tags);
      if (url.includes("/api/v2/galleries/123"))
        return jsonResponse({ ...(galleryDetailPayload() as object), tags });
      if (url.includes("/api/v2/search"))
        return jsonResponse({
          result: [
            {
              id: 123,
              media_id: "m123",
              english_title: "Some Title",
              num_pages: 12,
              tag_ids: tags.map(({ id }) => id),
            },
          ],
          num_pages: 1,
          per_page: 25,
          total: 1,
        });
      return jsonResponse({}, 404);
    };

    const [row] = await nhentaiProvider.search("some query");
    const gallery = await nhentaiProvider.getGallery("123");

    for (const result of [row, gallery]) {
      assert.deepEqual(result.tags, [
        ...Array.from({ length: 40 }, (_, index) => `tag ${index + 1}`),
        edition,
      ]);
      assert.deepEqual(result.tagNamespaces, Array(41).fill("tag"));
      assert.deepEqual(result.characters, ["censored"]);
    }
  });

test("search URL uses the documented query/page/sort parameters (no limit param)", async () => {
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    if (url.includes("/api/v2/search"))
      return jsonResponse({ result: [], num_pages: 0, per_page: 25, total: 0 });
    return jsonResponse([]);
  };

  await nhentaiProvider.search("k", 5, "popular-week");
  const searchReq = requests.find((r) => r.url.includes("/api/v2/search"))!;
  const u = new URL(searchReq.url);
  assert.equal(u.pathname, "/api/v2/search");
  assert.equal(u.searchParams.get("query"), "k language:english");
  assert.equal(u.searchParams.get("page"), "1");
  assert.equal(u.searchParams.get("sort"), "popular-week");
  assert.equal(u.searchParams.get("limit"), null);

  requests = [];
  await nhentaiProvider.search("k", 5, "popular-year");
  const unsorted = requests.find((r) => r.url.includes("/api/v2/search"))!;
  assert.equal(new URL(unsorted.url).searchParams.get("sort"), null);
});

test("API key is sent as `Authorization: Key <key>` on every request", async () => {
  process.env.NHENTAI_API_KEY = "test-key-123";
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    if (url.includes("/api/v2/galleries/123"))
      return jsonResponse(galleryDetailPayload());
    if (url.includes("/api/v2/tags/search")) return jsonResponse([]);
    return jsonResponse({}, 404);
  };

  await nhentaiProvider.getGallery("123");
  // The CDN config may be cached from earlier tests, so at least the gallery
  // request itself must have fired — and every captured request must carry the
  // documented `Authorization: Key <key>` header.
  assert.ok(requests.length >= 1);
  const authHeaders = requests
    .map((r) => (r.init?.headers as Record<string, string>)?.Authorization)
    .filter(Boolean);
  assert.ok(authHeaders.length === requests.length);
  for (const h of authHeaders) assert.equal(h, "Key test-key-123");
});

test("suggest uses the official POST /api/v2/tags/search first when an API key is configured", async () => {
  process.env.NHENTAI_API_KEY = "test-key-123";
  const postBodies: string[] = [];
  handler = (url, init) => {
    if (url.includes("/api/v2/tags/search")) {
      assert.equal(init?.method, "POST");
      postBodies.push(String(init?.body));
      const auth = (init?.headers as Record<string, string>)?.Authorization;
      assert.equal(auth, "Key test-key-123");
      assert.equal(
        (init?.headers as Record<string, string>)?.["Content-Type"],
        "application/json"
      );
      return jsonResponse([apiTag(10, "artist", "artist a", 5)]);
    }
    return jsonResponse({}, 404);
  };

  const out = await nhentaiProvider.suggest!("art", 5);
  // The direct POST answered — no curl subprocess was needed, and the request
  // body followed the documented AutocompleteRequest shape.
  assert.equal(postBodies.length, 1);
  assert.deepEqual(JSON.parse(postBodies[0]), { query: "art", limit: 5 });
  assert.equal(out.length, 1);
  assert.equal(out[0].type, "artist");
  assert.equal(out[0].filter, 'artist:"artist a"');
});

/** A page as a gallery's details list it. */
const listedPage = (number: number, size: object = {}) => ({
  number,
  path: `galleries/m123/${number}.jpg`,
  // Not derivable from the path: the address must be used as it is listed.
  thumbnail: `galleries/m123/${number}t.jpg.webp`,
  ...size,
});

test("a gallery's small pages are the thumbnails its details list, in page order and with the page sizes nHentai states", async () => {
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    if (url.endsWith("/api/v2/galleries/123"))
      return jsonResponse({
        ...(galleryDetailPayload() as object),
        num_pages: 3,
        pages: [
          listedPage(2, { width: 2560, height: 1810 }),
          listedPage(1, { width: 1280, height: 1810 }),
          listedPage(3, { width: 0, height: "1810" }),
        ],
      });
    return jsonResponse({}, 404);
  };

  assert.deepEqual(await nhentaiProvider.getSmallPages!("123"), [
    {
      url: "https://t1.nhentai.net/galleries/m123/1t.jpg.webp",
      pageSize: { width: 1280, height: 1810 },
    },
    {
      url: "https://t1.nhentai.net/galleries/m123/2t.jpg.webp",
      pageSize: { width: 2560, height: 1810 },
    },
    { url: "https://t1.nhentai.net/galleries/m123/3t.jpg.webp" },
  ]);
  assert.equal(
    requests.filter(({ url }) => url.includes("/galleries/")).length,
    1
  );
});

test("a gallery whose page thumbnails are not all listed gives no small pages, rather than guessed or shifted ones", async () => {
  let pages: object[] = [];
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    return jsonResponse({
      ...(galleryDetailPayload() as object),
      num_pages: 2,
      pages,
    });
  };
  for (pages of [
    [],
    [listedPage(1), { number: 2, path: "galleries/m123/2.jpg" }],
    [listedPage(1), listedPage(3)],
    [listedPage(1)],
  ])
    await assert.rejects(
      nhentaiProvider.getSmallPages!("123"),
      ImagesGoneError
    );
});

test("nHentai naming no thumbnail server is a failure, not a gallery whose images are gone", async (t) => {
  let cdn: object = CDN;
  handler = (url) =>
    jsonResponse(url.includes("/api/v2/cdn") ? cdn : galleryDetailPayload());
  const gallery = await nhentaiProvider.getGallery("123");
  const reloadServers = () =>
    gallery.resolvePageUrl!(0, { forceRefresh: true });
  t.after(async () => {
    cdn = CDN;
    await reloadServers();
  });

  cdn = { image_servers: CDN.image_servers };
  await reloadServers();

  await assert.rejects(
    nhentaiProvider.getSmallPages!("123"),
    (error) => !(error instanceof ImagesGoneError)
  );
});

const detailRequests = () =>
  requests.filter(({ url }) => url.includes("/api/v2/galleries/")).length;

test("after nHentai refuses a page check its details, only page checks stop asking", async (t) => {
  const pause = nhentaiRateLimits.imagePauseMs;
  t.after(() => {
    nhentaiRateLimits.imagePauseMs = pause;
  });
  nhentaiRateLimits.imagePauseMs = 60_000;
  let refusing = true;
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    return refusing
      ? jsonResponse({}, 429)
      : jsonResponse(galleryDetailPayload());
  };
  const pageCheck = () =>
    assert.rejects(nhentaiProvider.getSmallPages!("123"), ImagesRefusedError);

  await pageCheck();
  refusing = false;
  await pageCheck();
  assert.equal(detailRequests(), 1);

  await nhentaiProvider.imageLimit!.turn();
  assert.ok((await nhentaiProvider.getGallery("123")).pages.length > 0);
  assert.equal(detailRequests(), 2);
  await pageCheck();
  assert.equal(detailRequests(), 2);
  nhentaiRateLimits.imagePauseMs = 0;
  assert.ok((await nhentaiProvider.getSmallPages!("123")).length > 0);
  assert.equal(detailRequests(), 3);
});

const tag = (type: string, name: string) => ({ type, name });

test("a refused tag check leaves page checks going, and none is sent while those are refused", async (t) => {
  const pause = nhentaiRateLimits.imagePauseMs;
  t.after(() => {
    nhentaiRateLimits.imagePauseMs = pause;
  });
  nhentaiRateLimits.imagePauseMs = 200;
  // What an earlier test was refused lapses first.
  await new Promise((resolve) => setTimeout(resolve, 210));
  let status = 429;
  handler = (url) =>
    url.includes("/api/v2/cdn")
      ? jsonResponse(CDN)
      : jsonResponse(status === 200 ? galleryDetailPayload() : {}, status);
  await assert.rejects(
    nhentaiProvider.getGalleryTags!("123"),
    ImagesRefusedError
  );
  status = 200;
  assert.ok((await nhentaiProvider.getSmallPages!("123")).length > 0);

  status = 429;
  await assert.rejects(
    nhentaiProvider.getSmallPages!("123"),
    ImagesRefusedError
  );
  const sent = detailRequests();
  await assert.rejects(
    nhentaiProvider.getGalleryTags!("123"),
    ImagesRefusedError
  );
  assert.equal(detailRequests(), sent);
});

test("every tag of an nHentai gallery is listed with one request, and one that is gone is told from an outage", async (t) => {
  const pause = nhentaiRateLimits.imagePauseMs;
  t.after(() => {
    nhentaiRateLimits.imagePauseMs = pause;
  });
  nhentaiRateLimits.imagePauseMs = 0;
  const names = Array.from({ length: 45 }, (_, index) => `tag ${index + 1}`);
  handler = () =>
    jsonResponse({
      ...(galleryDetailPayload() as object),
      tags: [
        tag("artist", "Censored"),
        ...names.map((name) => tag("tag", name)),
        tag("tag", "uncensored"),
      ],
    });
  assert.deepEqual(await nhentaiProvider.getGalleryTags!("123"), [
    ...names,
    "uncensored",
  ]);
  assert.equal(requests.length, 1);

  for (const [status, expected] of [
    [404, ImagesGoneError],
    [429, ImagesRefusedError],
    [503, /HTTP 503/],
  ] as const) {
    requests.length = 0;
    handler = () => jsonResponse({}, status);
    await assert.rejects(nhentaiProvider.getGalleryTags!("123"), expected);
    assert.equal(requests.length, 1, "asked once, whoever checks tries later");
  }
  // An answer that lists no tags at all says nothing about the gallery.
  handler = () => jsonResponse({ id: 123 });
  await assert.rejects(
    nhentaiProvider.getGalleryTags!("123"),
    (error) => !(error instanceof ImagesGoneError)
  );
});

test("page URLs use the first image server with same-quality alternates as fallbacks", async () => {
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    if (url.includes("/api/v2/galleries/123"))
      return jsonResponse(galleryDetailPayload());
    return jsonResponse({}, 404);
  };

  const gallery = await nhentaiProvider.getGallery("123");
  assert.equal(gallery.pages[0], "https://i1.nhentai.net/galleries/m123/1.jpg");
  // Full-res alternate server first — NOT the low-res thumbnail.
  assert.equal(
    gallery.pageFallbacks?.[0],
    "https://i2.nhentai.net/galleries/m123/1.jpg"
  );

  // Detail mapping: titleAlt, parodies/groups/characters, language.
  assert.equal(gallery.title, "Pretty Title");
  assert.equal(gallery.titleAlt, "日本語タイトル");
  assert.deepEqual(gallery.parodies, ["parody p"]);
  assert.equal(gallery.series, "parody p");
  assert.deepEqual(gallery.groups, ["circle c"]);
  assert.deepEqual(gallery.characters, ["char ch"]);
  assert.equal(gallery.language, "English");
  assert.equal(gallery.uploadedAt, new Date(1700000000 * 1000).toISOString());
  assert.equal(
    gallery.coverUrl,
    "https://t1.nhentai.net/galleries/m123/cover.webp"
  );

  // resolvePageUrl with forceRefresh rebuilds against fresh CDN config; with a
  // single image server left, the thumbnail becomes the last-resort fallback.
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) {
      return jsonResponse({
        image_servers: ["https://i9.nhentai.net"],
        thumb_servers: ["https://t9.nhentai.net"],
      });
    }
    return jsonResponse({}, 404);
  };
  const rebuilt = await gallery.resolvePageUrl!(0, { forceRefresh: true });
  assert.deepEqual(rebuilt, [
    "https://i9.nhentai.net/galleries/m123/1.jpg",
    "https://t9.nhentai.net/galleries/m123/1t.jpg",
  ]);
  assert.deepEqual(await gallery.resolvePageUrl!(5), []);
});

test("the CDN server list is reused for an hour and refreshed by a page 404 or after six hours", async () => {
  let cdnRequests = 0;
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) {
      cdnRequests++;
      return jsonResponse(CDN);
    }
    if (url.includes("/api/v2/galleries/123"))
      return jsonResponse(galleryDetailPayload());
    return jsonResponse({}, 404);
  };
  // Drive the clock through a window that ends before real time, so the
  // throttle's last-request timestamps are in the past once the real clock is
  // back. Within the window, negative gaps let requests run although earlier
  // tests left later (real-time) timestamps; beforeEach restores the gaps.
  const realNow = Date.now;
  let now = realNow() - 8 * 60 * 60_000;
  for (const cls of ["gallery", "listing", "search", "tags"] as const) {
    nhentaiRateLimits.intervalMs[cls] = -24 * 60 * 60_000;
    nhentaiRateLimits.anonIntervalMs[cls] = -24 * 60 * 60_000;
  }
  nhentaiRateLimits.minAnyGapMs = -24 * 60 * 60_000;
  Date.now = () => now;
  try {
    const gallery = await nhentaiProvider.getGallery("123");
    // A forced refresh (what a page 404 triggers) always asks nHentai.
    await gallery.resolvePageUrl!(0, { forceRefresh: true });
    const loaded = cdnRequests;

    now += 60 * 60_000;
    await nhentaiProvider.getGallery("123");
    await gallery.resolvePageUrl!(0);
    assert.equal(cdnRequests, loaded, "an hour later the list is reused");

    await gallery.resolvePageUrl!(0, { forceRefresh: true });
    assert.equal(cdnRequests, loaded + 1, "a page 404 still refreshes it");

    now += 6 * 60 * 60_000 + 1;
    await gallery.resolvePageUrl!(0);
    assert.equal(cdnRequests, loaded + 2, "six hours later it is reloaded");
  } finally {
    Date.now = realNow;
  }
});

test("429 responses are retried with capped backoff, then succeed", async () => {
  let searchCalls = 0;
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    if (url.includes("/api/v2/search")) {
      searchCalls++;
      return searchCalls <= 2
        ? jsonResponse({ error: "slow down" }, 429)
        : jsonResponse(searchPayload());
    }
    if (url.includes("/api/v2/tags/ids"))
      return jsonResponse(Object.values(TAGS_BY_ID));
    return jsonResponse({}, 404);
  };

  const rows = await nhentaiProvider.search("k");
  assert.equal(searchCalls, 3);
  assert.equal(rows.length, 1);
});

test("sustained 429 exhausts the bounded retries and surfaces a rate-limit error", async () => {
  let searchCalls = 0;
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    if (url.includes("/api/v2/search")) {
      searchCalls++;
      return jsonResponse({ error: "slow down" }, 429);
    }
    return jsonResponse({}, 404);
  };

  await assert.rejects(
    nhentaiProvider.search("k"),
    /rate-limiting this search/
  );
  // Initial attempt + nhentaiRateLimits.maxRetries (3) retries.
  assert.equal(searchCalls, 4);
});

for (const { query, expected } of [
  {
    query:
      'artist:"Sample Artist" -tag:"full color" pages:>20 favorites:>=100 uploaded:<7d',
    expected:
      'artist:"Sample Artist" -tag:"full color" pages:>20 favorites:>=100 uploaded:<7d language:english',
  },
  {
    query: 'LANGUAGES:"Japanese" sample',
    expected: 'LANGUAGES:"Japanese" sample',
  },
  {
    query: "artist:mana language:english language:japanese",
    expected: "artist:mana language:english language:japanese",
  },
  {
    query: "-language:japanese sample",
    expected: "-language:japanese sample language:english",
  },
  {
    query: 'title:"a language:japanese example"',
    expected: 'title:"a language:japanese example" language:english',
  },
  {
    query: '"exact phrase" parodies:sample pages:<=30',
    expected: '"exact phrase" parodies:sample pages:<=30 language:english',
  },
  // language:all searches every language instead of adding the English default.
  { query: "sample language:all", expected: "sample" },
  { query: "LANGUAGES:ALL sample", expected: "sample" },
  { query: 'Language:"All" sample pages:>20', expected: "sample pages:>20" },
  {
    query: 'title:"a language:all example"',
    expected: 'title:"a language:all example" language:english',
  },
  {
    query: '"language:all" sample',
    expected: '"language:all" sample language:english',
  },
]) {
  test(`website query syntax and language choices reach nHentai as typed: ${query}`, async () => {
    answerNothing();
    await nhentaiProvider.search(query);
    assert.equal(sentQueries()[0], expected);
  });
}

test("language:all alone is an empty search, like an empty query, with or without bans", async () => {
  answerNothing();
  assert.deepEqual(await nhentaiProvider.search("language:all"), []);
  // Banned-tag exclusions alone are not a search either.
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    nhentaiBannedTags: ["blocked tag"],
  });
  assert.deepEqual(
    await nhentaiProvider.searchPage(' Language:"All" ', 0, 25),
    { items: [], total: 0 }
  );
  assert.ok(!requests.some((r) => r.url.includes("/api/v2/search")));
});

test("language:all is stripped from paged searches and banned tags still apply", async () => {
  answerNothing();
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    nhentaiBannedTags: ["blocked tag"],
  });
  await nhentaiProvider.searchPage("sample language:all", 0, 25);
  assert.equal(sentQueries()[0], 'sample -"blocked tag"');
});

test("artist searches with language:all use the artist listing unfiltered by language", async () => {
  const artist = apiTag(9110, "artist", "polyglot");
  const english = apiTag(9160, "language", "english");
  const japanese = apiTag(9161, "language", "japanese");
  handler = (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/api/v2/cdn") return jsonResponse(CDN);
    if (url.pathname === "/api/v2/tags/artist/polyglot")
      return jsonResponse(artist);
    if (url.pathname === "/api/v2/tags/ids")
      return jsonResponse([artist, english, japanese]);
    if (url.pathname === "/api/v2/galleries/tagged")
      return jsonResponse({
        result: [
          { id: 9101, english_title: "English", tag_ids: [9110, 9160] },
          { id: 9102, english_title: "Japanese", tag_ids: [9110, 9161] },
        ],
        num_pages: 1,
        per_page: 100,
        total: 2,
      });
    throw new Error(`Unexpected request: ${url.pathname}`);
  };
  const result = await nhentaiProvider.searchPage(
    "artist:polyglot language:all",
    0,
    25,
    "popular-today"
  );
  assert.deepEqual(
    result.items.map((row) => row.galleryId),
    ["9101", "9102"]
  );
  assert.ok(
    !requests.some((r) => {
      const requestPath = new URL(r.url).pathname;
      return (
        requestPath === "/api/v2/search" ||
        requestPath.startsWith("/api/v2/tags/language")
      );
    })
  );
});

test("artist searches use exact artist listings with English filtering, bans, and filtered pagination", async () => {
  const artist = apiTag(9010, "artist", "mana");
  const english = apiTag(9060, "language", "english");
  const japanese = apiTag(9061, "language", "japanese");
  const banned = apiTag(9020, "tag", "blocked tag");
  const other = apiTag(9011, "artist", "manatsu");
  const rows = [
    {
      id: 9001,
      english_title: "English one",
      tag_ids: [9010, 9060],
      num_pages: 12,
    },
    {
      id: 9002,
      english_title: "Japanese",
      tag_ids: [9010, 9061],
      num_pages: 13,
    },
    {
      id: 9003,
      english_title: "English banned",
      tag_ids: [9010, 9060, 9020],
      num_pages: 14,
    },
    {
      id: 9004,
      english_title: "English two",
      tag_ids: [9010, 9060],
      num_pages: 15,
    },
    {
      id: 9005,
      english_title: "Wrong artist",
      tag_ids: [9011, 9060],
      num_pages: 16,
    },
  ];
  handler = (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/api/v2/cdn") return jsonResponse(CDN);
    if (url.pathname === "/api/v2/tags/artist/mana")
      return jsonResponse(artist);
    if (url.pathname === "/api/v2/tags/language/english")
      return jsonResponse(english);
    if (url.pathname === "/api/v2/tags/language/japanese")
      return jsonResponse(japanese);
    if (url.pathname === "/api/v2/tags/ids")
      return jsonResponse([artist, english, japanese, banned, other]);
    if (url.pathname === "/api/v2/galleries/tagged") {
      assert.equal(url.searchParams.get("tag_id"), "9010");
      assert.equal(url.searchParams.get("sort"), "popular-week");
      assert.equal(url.searchParams.get("per_page"), "100");
      return jsonResponse({
        result:
          url.searchParams.get("page") === "1"
            ? rows.slice(0, 3)
            : rows.slice(3),
        num_pages: 2,
        per_page: 3,
        total: null,
      });
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  };
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    nhentaiBannedTags: ["blocked tag"],
  });
  const first = await nhentaiProvider.searchPage(
    'artist:"mana"',
    0,
    1,
    "popular-week"
  );
  assert.equal(first.total, 2);
  assert.deepEqual(
    first.items.map((row) => row.galleryId),
    ["9001"]
  );
  assert.deepEqual(first.items[0].artists, ["mana"]);
  const next = await nhentaiProvider.searchPage(
    "artist:mana",
    1,
    1,
    "popular-week"
  );
  assert.equal(next.total, 2);
  assert.deepEqual(
    next.items.map((row) => row.galleryId),
    ["9004"]
  );
  assert.equal(
    requests.filter((r) => r.url.includes("/galleries/tagged")).length,
    2,
    "paging reuses the artist index"
  );
  assert.deepEqual(
    (
      await nhentaiProvider.search(
        "https://nhentai.net/artist/mana/",
        10,
        "popular-week"
      )
    ).map((row) => row.galleryId),
    ["9001", "9004"]
  );
  const explicit = await nhentaiProvider.searchPage(
    'language:japanese artist:"mana"',
    0,
    25,
    "popular-week"
  );
  assert.deepEqual(
    explicit.items.map((row) => row.galleryId),
    ["9002"]
  );
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, nhentaiBannedTags: [] });
  assert.equal(
    (await nhentaiProvider.searchPage("artist:mana", 0, 25, "popular-week"))
      .total,
    3,
    "changed bans apply to the cached index"
  );
  assert.ok(
    !requests.some((r) => new URL(r.url).pathname === "/api/v2/search")
  );
});

for (const { what, query, sent, tags } of [
  {
    what: "an artist whose slug",
    query: 'artist:"unslugged artist"',
    sent: 'artist:"unslugged artist" language:english',
    tags: {},
  },
  {
    what: "a resolved artist whose language",
    query: "artist:linguist language:klingon",
    sent: "artist:linguist language:klingon",
    tags: {
      "/api/v2/tags/artist/linguist": apiTag(9130, "artist", "linguist"),
    },
  },
] as {
  what: string;
  query: string;
  sent: string;
  tags: Record<string, unknown>;
}[])
  test(`${what} does not resolve falls back to the normal search`, async () => {
    handler = (raw) => {
      const { pathname } = new URL(raw);
      if (pathname === "/api/v2/cdn") return jsonResponse(CDN);
      if (pathname === "/api/v2/tags/ids")
        return jsonResponse([TAGS_BY_ID[10], TAGS_BY_ID[60]]);
      if (pathname === "/api/v2/search")
        return jsonResponse({
          result: [searchRow(9101, "Found by search", [10, 60])],
          num_pages: 1,
          per_page: 25,
          total: 1,
        });
      const found = tags[pathname];
      return jsonResponse(found ?? {}, found ? 200 : 404);
    };
    const searchQueries = () =>
      requests
        .filter((r) => new URL(r.url).pathname === "/api/v2/search")
        .map((r) => new URL(r.url).searchParams.get("query"));

    const paged = await nhentaiProvider.searchPage(query, 0, 25);
    assert.deepEqual(
      paged.items.map((row) => row.galleryId),
      ["9101"]
    );
    assert.equal(paged.total, 1);
    assert.deepEqual(searchQueries(), [sent]);

    requests = [];
    assert.deepEqual(
      (await nhentaiProvider.search(query)).map((row) => row.galleryId),
      ["9101"]
    );
    assert.deepEqual(searchQueries(), [sent]);
  });

test("a resolved artist with an empty listing returns nothing without a normal search", async () => {
  const artist = apiTag(9120, "artist", "empty artist");
  handler = (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/api/v2/tags/artist/empty-artist")
      return jsonResponse(artist);
    if (url.pathname === "/api/v2/tags/language/english")
      return jsonResponse(apiTag(9060, "language", "english"));
    if (url.pathname === "/api/v2/galleries/tagged")
      return jsonResponse({ result: [], num_pages: 0 });
    throw new Error(`Unexpected request: ${url.pathname}`);
  };
  assert.deepEqual(
    await nhentaiProvider.searchPage('artist:"empty artist"', 0, 25),
    { items: [], total: 0 }
  );
  assert.deepEqual(await nhentaiProvider.search('artist:"empty artist"'), []);
  assert.ok(
    !requests.some((r) => new URL(r.url).pathname === "/api/v2/search")
  );
});

/** Serve one artist listing page with the given rows and tag metadata. */
function serveArtistListing(
  artist: { id: number; type: string; name: string; slug: string },
  rows: Array<{ id: number; english_title: string; tag_ids: number[] }>,
  tags: Array<{ id: number; type: string; name: string; slug: string }>
): void {
  const english = apiTag(9060, "language", "english");
  handler = (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/api/v2/cdn") return jsonResponse(CDN);
    if (url.pathname === `/api/v2/tags/artist/${artist.slug}`)
      return jsonResponse(artist);
    if (url.pathname === "/api/v2/tags/language/english")
      return jsonResponse(english);
    if (url.pathname === "/api/v2/tags/ids")
      return jsonResponse([artist, english, ...tags]);
    if (url.pathname === "/api/v2/galleries/tagged")
      return jsonResponse({
        result: rows.map((row) => ({ ...row, num_pages: 10 })),
        num_pages: 1,
      });
    throw new Error(`Unexpected request: ${url.pathname}`);
  };
}

test("a bare ban drops artist galleries with that exact tag or title word, not substrings", async () => {
  const artist = apiTag(9200, "artist", "ban a");
  const ntr = apiTag(9201, "tag", "ntr");
  const ntrLike = apiTag(9202, "tag", "ntrx");
  serveArtistListing(
    artist,
    [
      { id: 9211, english_title: "Country Road", tag_ids: [9200, 9060] },
      { id: 9212, english_title: "Tagged", tag_ids: [9200, 9060, 9201] },
      { id: 9213, english_title: "NTR Story", tag_ids: [9200, 9060] },
      { id: 9214, english_title: "Entrance", tag_ids: [9200, 9060, 9202] },
      { id: 9215, english_title: "Last (ntr)", tag_ids: [9200, 9060] },
    ],
    [ntr, ntrLike]
  );
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, nhentaiBannedTags: ["ntr"] });
  const paged = await nhentaiProvider.searchPage('artist:"ban a"', 0, 1);
  assert.equal(paged.total, 2, "the total counts only surviving galleries");
  assert.deepEqual(
    paged.items.map((row) => row.galleryId),
    ["9211"]
  );
  assert.deepEqual(
    (await nhentaiProvider.searchPage('artist:"ban a"', 1, 1)).items.map(
      (row) => row.galleryId
    ),
    ["9214"]
  );
  assert.deepEqual(
    (await nhentaiProvider.search('artist:"ban a"')).map(
      (row) => row.galleryId
    ),
    ["9211", "9214"]
  );
});

test("a namespaced ban drops only artist galleries with exactly that tag in that namespace", async () => {
  const artist = apiTag(9300, "artist", "ban b");
  const exact = apiTag(9301, "tag", "big breasts");
  const longer = apiTag(9302, "tag", "big breasts expansion");
  const otherNs = {
    ...apiTag(9303, "parody", "big breasts"),
    slug: "big-breasts-parody",
  };
  serveArtistListing(
    artist,
    [
      { id: 9311, english_title: "Exact", tag_ids: [9300, 9060, 9301] },
      { id: 9312, english_title: "Longer", tag_ids: [9300, 9060, 9302] },
      { id: 9313, english_title: "Other ns", tag_ids: [9300, 9060, 9303] },
      { id: 9314, english_title: "Big Breasts Title", tag_ids: [9300, 9060] },
    ],
    [exact, longer, otherNs]
  );
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    nhentaiBannedTags: ["tag:Big Breasts"],
  });
  const paged = await nhentaiProvider.searchPage('artist:"ban b"', 0, 25);
  assert.equal(paged.total, 3);
  assert.deepEqual(
    paged.items.map((row) => row.galleryId),
    ["9312", "9313", "9314"]
  );
});

test("artist listing failures remain errors and can be retried", async () => {
  const artist = apiTag(9990, "artist", "retry artist");
  let fail = true;
  handler = (url) => {
    if (url.endsWith("/tags/artist/retry-artist")) return jsonResponse(artist);
    if (url.includes("/tags/language/english"))
      return jsonResponse(apiTag(9060, "language", "english"));
    if (url.includes("/galleries/tagged"))
      return fail
        ? jsonResponse({}, 403)
        : jsonResponse({ result: [], num_pages: 0 });
    throw new Error("Unexpected request");
  };
  await assert.rejects(
    nhentaiProvider.search('artist:"retry artist"'),
    /artist listing failed/
  );
  fail = false;
  assert.deepEqual(await nhentaiProvider.search('artist:"retry artist"'), []);
});

test("configured exclusions preserve scoped multi-word tags", async () => {
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    nhentaiBannedTags: ["full color", 'artists:"Sample Artist"', "FULL COLOR"],
  });
  answerNothing();
  await nhentaiProvider.search("sample");
  assert.equal(
    sentQueries()[0],
    'sample language:english -"full color" -artist:"Sample Artist"'
  );
});
function pagePayload(page: number, total: number, perPage = 25) {
  return {
    result: Array.from(
      { length: Math.max(0, Math.min(perPage, total - (page - 1) * perPage)) },
      (_, index) => ({
        id: (page - 1) * perPage + index + 1,
        english_title: "Sample title",
        num_pages: 28,
        tag_ids: [],
      })
    ),
    num_pages: Math.ceil(total / perPage),
    per_page: perPage,
    total,
  };
}

test("paged searches access matches beyond the old 250-result ceiling with one search request", async () => {
  handler = (url) =>
    url.includes("/api/v2/search")
      ? jsonResponse(
          pagePayload(Number(new URL(url).searchParams.get("page")), 1301)
        )
      : jsonResponse(CDN);
  const result = await nhentaiProvider.searchPage(
    "sample",
    1100,
    25,
    "popular-week"
  );
  assert.equal(result.total, 1301);
  assert.deepEqual(
    result.items.map((item) => Number(item.galleryId)),
    Array.from({ length: 25 }, (_, index) => 1101 + index)
  );
  const searches = requests.filter((request) =>
    request.url.includes("/api/v2/search")
  );
  assert.equal(searches.length, 1);
  assert.equal(new URL(searches[0].url).searchParams.get("page"), "45");
  assert.equal(
    new URL(searches[0].url).searchParams.get("query"),
    "sample language:english"
  );
});

test("unaligned search windows slice adjacent API pages without duplicates", async () => {
  handler = (url) =>
    url.includes("/api/v2/search")
      ? jsonResponse(
          pagePayload(Number(new URL(url).searchParams.get("page")), 60)
        )
      : jsonResponse(CDN);
  const result = await nhentaiProvider.searchPage("sample", 24, 3);
  assert.equal(result.total, 60);
  assert.deepEqual(
    result.items.map((item) => Number(item.galleryId)),
    [25, 26, 27]
  );
  assert.equal(
    requests.filter((request) => request.url.includes("/api/v2/search")).length,
    2
  );
});

test("without a reported total the page count bounds it until the last page", async () => {
  handler = (url) =>
    url.includes("/api/v2/search")
      ? jsonResponse({
          ...pagePayload(Number(new URL(url).searchParams.get("page")), 52),
          total: null,
        })
      : jsonResponse(CDN);
  for (const [offset, items, total] of [
    [0, 25, 75],
    [50, 2, 52],
    [75, 0, 75],
  ]) {
    const result = await nhentaiProvider.searchPage("sample", offset, 25);
    assert.deepEqual([result.items.length, result.total], [items, total]);
  }
  assert.equal(sentQueries().length, 3, "one search request per page");
});

test("a watched search records an empty results page as a failed check", async () => {
  handler = (url) =>
    url.includes("/api/v2/search")
      ? jsonResponse({ ...pagePayload(1, 60), result: [] })
      : jsonResponse(CDN);
  const watch = addWatchedSearch("nhentai", "sample");
  const { failed } = await checkWatchedSearches(() => undefined);
  assert.equal(failed, 1);
  assert.match(
    listWatchedSearches().find(({ id }) => id === watch.id)?.lastError ?? "",
    /Could not load this nHentai results page/
  );
});

test("a changed API page size is honored when resolving an offset", async () => {
  handler = (url) =>
    url.includes("/api/v2/search")
      ? jsonResponse(
          pagePayload(Number(new URL(url).searchParams.get("page")), 63, 10)
        )
      : jsonResponse(CDN);
  const result = await nhentaiProvider.searchPage("sample", 20, 5);
  assert.equal(result.total, 63);
  assert.deepEqual(
    result.items.map((item) => Number(item.galleryId)),
    [21, 22, 23, 24, 25]
  );
  assert.deepEqual(
    requests
      .filter((request) => request.url.includes("/api/v2/search"))
      .map((request) => new URL(request.url).searchParams.get("page")),
    ["1", "3"]
  );
});

test("gallery URLs and #IDs resolve directly without adding search filters", async () => {
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    nhentaiBannedTags: ["sample"],
  });
  handler = (url) =>
    url.includes("/api/v2/galleries/123")
      ? jsonResponse(galleryDetailPayload())
      : jsonResponse(CDN);
  for (const query of ["https://nhentai.net/g/123/", "#123"]) {
    const result = await nhentaiProvider.searchPage(query, 0, 25);
    assert.equal(result.total, 1);
    assert.equal(result.items[0].galleryId, "123");
  }
  assert.ok(
    !requests.some((request) => request.url.includes("/api/v2/search"))
  );
});

test("scoped autocomplete uses the website aliases, unquotes prefixes and retains typed names", async () => {
  process.env.NHENTAI_API_KEY = "test-key";
  handler = (url, init) => {
    assert.equal(url, "https://nhentai.net/api/v2/tags/search");
    assert.deepEqual(JSON.parse(String(init?.body)), {
      type: "artist",
      query: "sample artist",
      limit: 5,
    });
    return jsonResponse([{ type: "artist", name: "Sample Artist", count: 42 }]);
  };
  const result = await nhentaiProvider.suggest!('-artists:"sample artist', 5);
  assert.equal(result[0].filter, 'artist:"Sample Artist"');
});

test("numeric, date and title autocomplete never waste a tag API request", async () => {
  for (const query of [
    "pages:>20",
    "uploaded:7d",
    "favorites:>=100",
    'title:"sample"',
  ])
    assert.deepEqual(await nhentaiProvider.suggest!(query), []);
  assert.equal(requests.length, 0);
});

test("a capped artist search reads only the listing pages it needs", async () => {
  const artist = apiTag(9500, "artist", "lazy artist");
  // The english slug may already be cached (id 9060) by an earlier test; rows carry both ids.
  const english = apiTag(9560, "language", "english");
  const pages: string[] = [];
  handler = (raw) => {
    const url = new URL(raw);
    if (url.pathname === "/api/v2/cdn") return jsonResponse(CDN);
    if (url.pathname === "/api/v2/tags/artist/lazy-artist")
      return jsonResponse(artist);
    if (url.pathname === "/api/v2/tags/language/english")
      return jsonResponse(english);
    if (url.pathname === "/api/v2/tags/ids")
      return jsonResponse([artist, english]);
    if (url.pathname === "/api/v2/galleries/tagged") {
      const page = Number(url.searchParams.get("page"));
      pages.push(String(page));
      const result = Array.from({ length: 3 }, (_, i) => ({
        id: 9500 + page * 10 + i,
        english_title: "Row",
        tag_ids: [9500, 9560, 9060],
        num_pages: 5,
      }));
      return jsonResponse({ result, num_pages: 4 });
    }
    throw new Error(`Unexpected request: ${url.pathname}`);
  };
  const results = await nhentaiProvider.search('artist:"lazy artist"', 2);
  assert.equal(results.length, 2);
  assert.deepEqual(
    pages,
    ["1"],
    "two results need only the first listing page"
  );
  const paged = await nhentaiProvider.searchPage('artist:"lazy artist"', 3, 2);
  assert.equal(paged.items.length, 2);
  assert.deepEqual(pages, ["1", "2"], "the cached first page is reused");
});

test("autocomplete results are cached briefly and honor cancellation", async () => {
  process.env.NHENTAI_API_KEY = "test-key-123";
  let posts = 0;
  handler = (url) => {
    if (url.includes("/api/v2/tags/search")) {
      posts++;
      return jsonResponse([apiTag(11, "tag", "cached tag", 3)]);
    }
    return jsonResponse({}, 404);
  };
  const first = await nhentaiProvider.suggest!("cached", 5);
  const second = await nhentaiProvider.suggest!("cached", 5);
  assert.deepEqual(second, first);
  assert.equal(posts, 1, "a repeated prefix is served from the cache");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    nhentaiProvider.suggest!("uncached prefix", 5, undefined, controller.signal)
  );
  assert.equal(posts, 1, "an aborted lookup sends nothing");
});

/** One search row as the API lists it. */
function searchRow(id: number, title: string, tagIds: number[]) {
  return {
    id,
    media_id: `m${id}`,
    english_title: title,
    japanese_title: "",
    thumbnail: `galleries/m${id}/thumb.webp`,
    num_pages: 20,
    tag_ids: tagIds,
  };
}

test("the query for an artist's uncensored-marked galleries is answered by the search engine, in the requested language only", async () => {
  const { nhentaiDescriptor } =
    await import("../src/contracts/doujinProviders/nhentai.js");
  // As the live site answered on 2026-12-02: the `uncensored` keyword returns
  // a gallery carrying the tag and one marked only in its title.
  const knownTags: typeof TAGS_BY_ID = {
    ...TAGS_BY_ID,
    80: apiTag(80, "tag", "uncensored", 12),
  };
  handler = (url) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    if (url.includes("/api/v2/search"))
      return jsonResponse({
        result: [
          searchRow(501, "The Lantern Keeper [English]", [10, 60, 80]),
          searchRow(502, "Moth and Flame [English] [Uncensored]", [10, 60]),
        ],
        num_pages: 1,
        per_page: 25,
        total: 2,
      });
    if (url.includes("/api/v2/tags/ids")) {
      const ids = new URL(url).searchParams.get("ids")!.split(",").map(Number);
      return jsonResponse(ids.map((id) => knownTags[id]).filter(Boolean));
    }
    return jsonResponse({}, 404);
  };
  const { items, total } = await nhentaiProvider.searchPage(
    nhentaiDescriptor.uncensoredArtistQuery("Artist A"),
    0,
    100
  );

  assert.equal(total, 2);
  assert.deepEqual(
    items.map(({ galleryId, title, tags, artists, language }) => ({
      galleryId,
      title,
      tags,
      artists,
      language,
    })),
    [
      {
        galleryId: "501",
        title: "The Lantern Keeper [English]",
        tags: ["artist a", "english", "uncensored"],
        artists: ["artist a"],
        language: "English",
      },
      {
        galleryId: "502",
        title: "Moth and Flame [English] [Uncensored]",
        tags: ["artist a", "english"],
        artists: ["artist a"],
        language: "English",
      },
    ]
  );
  // The exact artist listing can't filter by marking, so it must not answer.
  assert.deepEqual(
    requests
      .map(({ url }) => new URL(url).pathname)
      .filter((pathname) => !/\/(?:search|cdn|tags\/ids)$/.test(pathname)),
    []
  );
  const [defaultQuery] = sentQueries();
  assert.deepEqual(defaultQuery.match(/language:\S+/g), ['language:"english"']);

  requests = [];
  await nhentaiProvider.searchPage(
    nhentaiDescriptor.uncensoredArtistQuery("Artist A", "Japanese"),
    0,
    100
  );
  assert.deepEqual(sentQueries()[0].match(/language:\S+/g), [
    'language:"japanese"',
  ]);
});

/**
 * nHentai with one artist per name given, whose galleries are the rows. Its
 * search finds the uncensored ones, as the live site does.
 */
function uncensoredArtistSite(
  artists: Record<
    string,
    {
      id: number;
      count: number;
      unknown?: boolean;
      rows: ReturnType<typeof searchRow>[];
    }
  >
) {
  const byName = (name: string) => {
    const artist = artists[name];
    return artist && !artist.unknown
      ? [apiTag(artist.id, "artist", name, artist.count)]
      : [];
  };
  handler = (address, init) => {
    const url = new URL(address);
    const at = url.pathname.replace("/api/v2", "");
    if (at === "/cdn") return jsonResponse(CDN);
    if (at === "/tags/language/vietnamese")
      return jsonResponse(apiTag(99010, "language", "vietnamese"));
    if (at === "/tags/tag/uncensored")
      return jsonResponse(apiTag(99080, "tag", "uncensored"));
    if (at === "/tags/search")
      return jsonResponse(
        byName((JSON.parse(String(init?.body)) as { query: string }).query)
      );
    if (at === "/tags/ids")
      return jsonResponse(
        url.searchParams
          .get("ids")!
          .split(",")
          .map((id) =>
            id === "99010"
              ? apiTag(99010, "language", "vietnamese")
              : id === "99080"
                ? apiTag(99080, "tag", "uncensored")
                : (Object.keys(artists)
                    .flatMap(byName)
                    .find((artist) => artist.id === Number(id)) ??
                  apiTag(Number(id), "tag", `tag ${id}`))
          )
      );
    if (at === "/galleries/tagged") {
      const artist = Object.values(artists).find(
        ({ id }) => id === Number(url.searchParams.get("tag_id"))
      )!;
      return jsonResponse({
        result: artist.rows,
        num_pages: 1,
        per_page: 100,
      });
    }
    if (at === "/search") {
      const name = /artist:"([^"]+)"/
        .exec(url.searchParams.get("query")!)![1]
        .toLowerCase();
      const result = artists[name].rows.filter(
        (row) =>
          row.tag_ids.includes(99010) &&
          (row.tag_ids.includes(99080) || /uncensored/i.test(row.english_title))
      );
      return jsonResponse({
        result,
        num_pages: 1,
        per_page: 25,
        total: result.length,
      });
    }
    return jsonResponse({}, 404);
  };
  process.env.NHENTAI_API_KEY = "test-key";
}
const rowsOf = (artist: number, first: number) => [
  searchRow(first, "Tagged", [artist, 99010, 99080]),
  searchRow(first + 1, "Marked in its title [Uncensored]", [artist, 99010]),
  searchRow(first + 2, "Censored", [artist, 99010]),
  searchRow(first + 3, "Another language [Uncensored]", [artist, 99080]),
];
/** Ask nHentai's search for something, so that the next search has to wait `ms`. */
async function searchTakenFor(ms: number, name: string): Promise<void> {
  await uncensoredBy(name);
  requests = [];
  nhentaiRateLimits.intervalMs.search = ms;
}
const askedFor = (endpoint: string) =>
  requests.filter(({ url }) => new URL(url).pathname.endsWith(endpoint)).length;
const uncensoredBy = (name: string) =>
  nhentaiProvider.searchPage(
    `artist:"${name}" uncensored language:"vietnamese"`,
    0,
    100,
    undefined,
    { requireMetadata: true }
  );
const idsIn = ({ items }: { items: { galleryId: string }[] }) =>
  items.map(({ galleryId }) => galleryId);

test("while nHentai's searches are taken, an artist's uncensored galleries are read off the artist's listing, with the same results", async () => {
  uncensoredArtistSite({
    "listing artist a": { id: 77101, count: 4, rows: rowsOf(77101, 77101_0) },
    "listing artist b": { id: 77102, count: 4, rows: rowsOf(77102, 77102_0) },
  });
  const searched = await uncensoredBy("Listing Artist A");
  assert.equal(askedFor("/api/v2/search"), 1, "a free search is used");
  assert.deepEqual(idsIn(searched), ["771010", "771011"]);
  await searchTakenFor(60_000, "Listing Artist A");

  const listed = await uncensoredBy("Listing Artist B");

  assert.equal(askedFor("/api/v2/search"), 0);
  assert.equal(askedFor("/galleries/tagged"), 1);
  assert.deepEqual(idsIn(listed), ["771020", "771021"]);
  assert.equal(listed.total, 2);
});

test("an artist nHentai lists too many galleries for, or doesn't know by that name, is searched for", async () => {
  uncensoredArtistSite({
    "paged artist a": { id: 77201, count: 4, rows: rowsOf(77201, 77201_0) },
    "paged artist b": { id: 77202, count: 350, rows: rowsOf(77202, 77202_0) },
    "paged artist c": {
      id: 77203,
      count: 4,
      unknown: true,
      rows: rowsOf(77203, 77203_0),
    },
  });
  await searchTakenFor(20, "Paged Artist A");

  const answers = await Promise.all(
    ["b", "c"].map((letter) => uncensoredBy(`Paged Artist ${letter}`))
  );

  assert.equal(askedFor("/tags/search"), 2, "both were looked up");
  assert.equal(askedFor("/api/v2/search"), 2);
  assert.deepEqual(answers.map(idsIn), [
    ["772020", "772021"],
    ["772030", "772031"],
  ]);
});

test("an artist search whose listing states more pages than nHentai shows ends at the page that isn't full", async () => {
  const listed: string[] = [];
  handler = (address) => {
    const url = new URL(address);
    const at = url.pathname.replace("/api/v2", "");
    if (at === "/cdn") return jsonResponse(CDN);
    if (at === "/tags/artist/partly-hidden")
      return jsonResponse(apiTag(77501, "artist", "partly hidden"));
    if (at === "/tags/ids") return jsonResponse([]);
    if (at !== "/galleries/tagged") return jsonResponse({}, 404);
    const page = url.searchParams.get("page")!;
    listed.push(page);
    return jsonResponse({
      result: page === "1" ? rowsOf(77501, 775010) : [],
      num_pages: 4,
      per_page: 100,
      total: null,
    });
  };

  const { items, total } = await nhentaiProvider.searchPage(
    'artist:"partly hidden" language:all',
    0,
    48
  );

  assert.equal(items.length, 4);
  assert.equal(total, 4);
  assert.deepEqual(listed, ["1"]);
});

test("artists read off their nHentai listings at the same time look up the language and the uncensored tag once", async () => {
  uncensoredArtistSite({
    "shared artist a": { id: 77601, count: 4, rows: rowsOf(77601, 776010) },
    "shared artist b": { id: 77602, count: 4, rows: rowsOf(77602, 776020) },
  });
  const site = handler;
  // A language no other test looked up.
  handler = (url, init) =>
    url.endsWith("/tags/language/polish")
      ? jsonResponse(apiTag(99010, "language", "polish"))
      : site(url, init);
  await searchTakenFor(60_000, "Shared Artist A");

  const answers = await Promise.all(
    ["a", "b"].map((letter) =>
      nhentaiProvider.searchPage(
        `artist:"Shared Artist ${letter}" uncensored language:"polish"`,
        0,
        100
      )
    )
  );

  assert.equal(askedFor("/api/v2/search"), 0);
  assert.equal(askedFor("/tags/language/polish"), 1);
  assert.deepEqual(answers.map(idsIn), [
    ["776010", "776011"],
    ["776020", "776021"],
  ]);
});

test("banned tags apply to galleries read off an nHentai artist listing", async () => {
  uncensoredArtistSite({
    "banned artist a": { id: 77301, count: 4, rows: [] },
    "banned artist b": {
      id: 77302,
      count: 2,
      rows: [
        searchRow(773020, "Kept", [77302, 99010, 99080]),
        searchRow(773021, "Banned", [77302, 99010, 99080, 77399]),
      ],
    },
  });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    nhentaiBannedTags: ["tag:tag 77399"],
  });
  await searchTakenFor(60_000, "Banned Artist A");

  const second = await uncensoredBy("Banned Artist B");

  assert.equal(askedFor("/galleries/tagged"), 1);
  assert.deepEqual(idsIn(second), ["773020"]);
});

test("tag lookups that wait for their turn at the same time share one request", async () => {
  uncensoredArtistSite({
    "tags artist a": {
      id: 77401,
      count: 1,
      rows: [searchRow(774010, "One", [77401, 99010, 99080, 77411])],
    },
    "tags artist b": {
      id: 77402,
      count: 1,
      rows: [searchRow(774020, "Two", [77402, 99010, 99080, 77412])],
    },
    "tags artist c": {
      id: 77403,
      count: 1,
      rows: [searchRow(774030, "Three", [77403, 99010, 99080, 77413])],
    },
  });
  // The first lookup takes the turn; the next two wait together.
  nhentaiRateLimits.intervalMs.tags = 30;
  nhentaiRateLimits.intervalMs.listing = 10_000;
  await uncensoredBy("Tags Artist A");
  const before = askedFor("/tags/ids");

  const answers = await Promise.all([
    uncensoredBy("Tags Artist B"),
    uncensoredBy("Tags Artist C"),
  ]);

  assert.equal(askedFor("/tags/ids") - before, 1);
  assert.deepEqual(
    answers.map(({ items }) => items[0].artists),
    [["tags artist b"], ["tags artist c"]]
  );
});

/** Hold the first tag request open while another search reads its rows. */
function overlappingLookups(first: number[], second = first) {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const batches: number[][] = [];
  let status = 200;
  handler = async (url, init) => {
    if (url.includes("/api/v2/cdn")) return jsonResponse(CDN);
    if (url.includes("/api/v2/search"))
      return jsonResponse({
        result: [
          searchRow(601, "Harbour", url.includes("second") ? second : first),
        ],
        num_pages: 1,
        per_page: 25,
        total: 1,
      });
    if (!url.includes("/api/v2/tags/ids")) return jsonResponse({}, 404);
    const ids = new URL(url).searchParams.get("ids")!.split(",").map(Number);
    batches.push(ids);
    started.resolve();
    await release.promise;
    init?.signal?.throwIfAborted();
    return jsonResponse(
      ids.map((id) => ({ id, type: "tag", name: `tag ${id}` })),
      status
    );
  };
  return {
    batches,
    started: started.promise,
    release: release.resolve,
    setStatus: (value: number) => {
      status = value;
    },
  };
}

test("overlapping tag IDs are fetched once and returned in each search's own order", async () => {
  const lookup = overlappingLookups([9501, 9502], [9503, 9502]);
  const first = nhentaiProvider.searchPage("first", 0, 1);
  await lookup.started;
  const second = nhentaiProvider.searchPage("second", 0, 1);
  await new Promise((resolve) => setImmediate(resolve));
  lookup.release();
  assert.deepEqual((await first).items[0].tags, ["tag 9501", "tag 9502"]);
  assert.deepEqual((await second).items[0].tags, ["tag 9503", "tag 9502"]);
  assert.deepEqual(lookup.batches, [[9501, 9502], [9503]]);
});

test("aborting the first search leaves its shared tag lookup available to the second", async () => {
  const lookup = overlappingLookups([9504]);
  const controller = new AbortController();
  const first = nhentaiProvider.searchPage("first", 0, 1, undefined, {
    signal: controller.signal,
  });
  await lookup.started;
  const second = nhentaiProvider.searchPage("second", 0, 1);
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort(new Error("Search cancelled"));
  await assert.rejects(first, /Search cancelled/);
  lookup.release();
  assert.deepEqual((await second).items[0].tags, ["tag 9504"]);
  assert.deepEqual(lookup.batches, [[9504]]);
});

test("the last tag waiter cancels the upstream read and a retry starts a fresh batch", async () => {
  const lookup = overlappingLookups([9506]);
  const controller = new AbortController();
  const first = nhentaiProvider.searchPage("first", 0, 1, undefined, {
    signal: controller.signal,
  });
  await lookup.started;
  controller.abort();
  await assert.rejects(first, { name: "AbortError" });
  const upstream = requests.find(({ url }) => url.includes("/api/v2/tags/ids"));
  assert.ok(upstream?.init?.signal?.aborted);
  const retry = nhentaiProvider.searchPage("second", 0, 1);
  await new Promise((resolve) => setImmediate(resolve));
  lookup.release();
  assert.deepEqual((await retry).items[0].tags, ["tag 9506"]);
  assert.deepEqual(lookup.batches, [[9506], [9506]]);
});

test("a shared tag failure only rejects callers requiring metadata and can be retried", async () => {
  const lookup = overlappingLookups([9505]);
  lookup.setStatus(403);
  const optional = nhentaiProvider.searchPage("first", 0, 1);
  await lookup.started;
  const required = nhentaiProvider.searchPage("second", 0, 1, undefined, {
    requireMetadata: true,
  });
  await new Promise((resolve) => setImmediate(resolve));
  lookup.release();
  await assert.rejects(required, /tag lookup failed \(HTTP 403\)/);
  assert.deepEqual((await optional).items[0].tags, []);
  assert.deepEqual(lookup.batches, [[9505]]);
  lookup.setStatus(200);
  const retry = await nhentaiProvider.searchPage("second", 0, 1);
  assert.deepEqual(retry.items[0].tags, ["tag 9505"]);
});

/** A tag in the fake autocomplete index. */
interface IndexTag {
  type: string;
  name: string;
  count: number;
}

/**
 * Answer `POST /api/v2/tags/search` the way the live site does (checked
 * 2026-12-06): a case-insensitive name-prefix match on the trimmed query,
 * restricted to `type` when given, exact names first, then most galleries
 * first, cut at `limit`.
 */
function serveTagSearch(index: IndexTag[], bodies: unknown[]): FetchHandler {
  return (url, init) => {
    if (!url.includes("/api/v2/tags/search")) return jsonResponse({}, 404);
    const body = JSON.parse(String(init?.body)) as {
      query: string;
      type?: string;
      limit: number;
    };
    bodies.push(body);
    const prefix = body.query.trim().toLowerCase();
    const matches = index
      .filter(
        (t) =>
          t.name.toLowerCase().startsWith(prefix) &&
          (!body.type || t.type === body.type)
      )
      .toSorted(
        (a, b) =>
          Number(b.name.toLowerCase() === prefix) -
            Number(a.name.toLowerCase() === prefix) || b.count - a.count
      );
    return jsonResponse(matches.slice(0, body.limit));
  };
}

const named = (suggestions: Array<{ type: string; name: string }>) =>
  suggestions.map((s) => `${s.type}:${s.name}`);

test("a longer prefix is narrowed locally from an exhaustive shorter prefix, ranked and filtered like nHentai", async () => {
  process.env.NHENTAI_API_KEY = "test-key";
  const bodies: unknown[] = [];
  handler = serveTagSearch(
    [
      { type: "tag", name: "quillfeather", count: 100 },
      { type: "tag", name: "quilla", count: 50 },
      { type: "artist", name: "quillan", count: 5 },
      { type: "group", name: "Quilla", count: 1 },
      { type: "parody", name: "quince", count: 70 },
    ],
    bodies
  );

  assert.deepEqual(named(await nhentaiProvider.suggest!("quil", 10)), [
    "tag:quillfeather",
    "tag:quilla",
    "artist:quillan",
    "group:Quilla",
  ]);
  assert.equal(bodies.length, 1);

  // Exact names move to the front, as nHentai ranks them.
  assert.deepEqual(named(await nhentaiProvider.suggest!("quilla", 10)), [
    "tag:quilla",
    "group:Quilla",
    "artist:quillan",
  ]);
  // Case, surrounding whitespace and a smaller limit are honoured.
  assert.deepEqual(named(await nhentaiProvider.suggest!(" QUILLA ", 1)), [
    "tag:quilla",
  ]);
  // A namespace narrows to that tag type.
  const artists = await nhentaiProvider.suggest!('artists:"quill', 10);
  assert.deepEqual(named(artists), ["artist:quillan"]);
  assert.equal(artists[0].filter, 'artist:"quillan"');
  assert.equal(artists[0].count, 5);
  // No entry can match: nothing to ask nHentai either.
  assert.deepEqual(await nhentaiProvider.suggest!("quilz", 10), []);
  assert.equal(bodies.length, 1, "every longer prefix was answered locally");
});

test("a longer prefix still asks nHentai when the shorter prefix's answer was cut at the limit", async () => {
  process.env.NHENTAI_API_KEY = "test-key";
  const bodies: unknown[] = [];
  handler = serveTagSearch(
    [
      { type: "tag", name: "trellis a", count: 30 },
      { type: "tag", name: "trellis b", count: 20 },
      { type: "artist", name: "trellisx", count: 1 },
    ],
    bodies
  );

  assert.equal((await nhentaiProvider.suggest!("trel", 2)).length, 2);
  // `trellisx` was cut off; only nHentai can say whether it matches.
  assert.deepEqual(named(await nhentaiProvider.suggest!("trellisx", 2)), [
    "artist:trellisx",
  ]);
  assert.equal(bodies.length, 2);
});

test("an answer with unparseable entries is not treated as exhaustive", async () => {
  process.env.NHENTAI_API_KEY = "test-key";
  let posts = 0;
  handler = (url, init) => {
    if (!url.includes("/api/v2/tags/search")) return jsonResponse({}, 404);
    posts++;
    const { query } = JSON.parse(String(init?.body)) as { query: string };
    return jsonResponse(
      query === "malf"
        ? [{ type: "tag", name: "malformed one", count: 3 }, { broken: true }]
        : [{ type: "tag", name: "malformed two", count: 2 }]
    );
  };

  assert.equal((await nhentaiProvider.suggest!("malf", 2)).length, 1);
  assert.deepEqual(named(await nhentaiProvider.suggest!("malformed", 2)), [
    "tag:malformed two",
  ]);
  assert.equal(posts, 2, "a full answer may hide more matches");
});

test("a namespaced prefix never answers an unscoped longer prefix", async () => {
  process.env.NHENTAI_API_KEY = "test-key";
  const bodies: unknown[] = [];
  handler = serveTagSearch(
    [
      { type: "artist", name: "vesperine", count: 4 },
      { type: "tag", name: "vespers", count: 9 },
    ],
    bodies
  );

  assert.deepEqual(named(await nhentaiProvider.suggest!("artist:vesp", 10)), [
    "artist:vesperine",
  ]);
  // Another namespace is not covered either.
  assert.deepEqual(named(await nhentaiProvider.suggest!("tag:vespe", 10)), [
    "tag:vespers",
  ]);
  assert.deepEqual(named(await nhentaiProvider.suggest!("vespe", 10)), [
    "tag:vespers",
    "artist:vesperine",
  ]);
  assert.equal(bodies.length, 3);
});

test("autocomplete that cannot get a suggestion slot within its wait budget is skipped at once and takes no slot", async () => {
  process.env.NHENTAI_API_KEY = "test-key-123";
  // Earlier rate-limit tests may have left nHentai's adaptive slowdown
  // raised, so the effective gap between slots is measured, not assumed.
  nhentaiRateLimits.intervalMs.suggest = 300;
  const asked: string[] = [];
  handler = (url, init) => {
    if (!url.includes("/api/v2/tags/search")) return jsonResponse({}, 404);
    const { query } = JSON.parse(String(init?.body)) as { query: string };
    asked.push(query);
    return jsonResponse([apiTag(12, "artist", `${query} one`)]);
  };
  await nhentaiProvider.suggest!("slotprimer", 5);
  let at = Date.now();
  await nhentaiProvider.suggest!("slotgap", 5);
  const slotGapMs = Date.now() - at;
  at = Date.now();

  await assert.rejects(
    nhentaiProvider.suggest!("overbudget", 5, undefined, undefined, {
      waitBudgetMs: 100,
    }),
    SuggestionsSkipped
  );
  assert.ok(Date.now() - at < slotGapMs / 2, "skipped without waiting");
  assert.deepEqual(asked, ["slotprimer", "slotgap"]);

  // A remembered answer still comes back within the budget.
  assert.deepEqual(
    named(
      await nhentaiProvider.suggest!("slotgap", 5, undefined, undefined, {
        waitBudgetMs: 100,
      })
    ),
    ["artist:slotgap one"]
  );

  // The skip neither took the next slot nor was remembered as "no tags".
  const answered = await nhentaiProvider.suggest!("overbudget", 5);
  const nextSlotMs = Date.now() - at;
  assert.deepEqual(named(answered), ["artist:overbudget one"]);
  assert.ok(
    nextSlotMs < slotGapMs * 1.6,
    `next slot after ${nextSlotMs}ms (gap ${slotGapMs}ms)`
  );
});

test("gallery details respect Retry-After and retain it for the download queue", async (t) => {
  const { setImmediate: flush } = await import("node:timers/promises");
  const { errorRetryAfterMs, retryTransient } =
    await import("../src/downloader/requests.js");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  handler = () =>
    new Response(null, { status: 429, headers: { "retry-after": "240" } });
  const result = retryTransient(
    () => nhentaiProvider.getGallery("123"),
    [2000]
  ).catch((error: unknown) => error);
  await flush();
  t.mock.timers.tick(239_999);
  await flush();
  assert.equal(requests.length, 1);
  t.mock.timers.tick(1);
  await flush();
  assert.equal(requests.length, 2);
  assert.equal(errorRetryAfterMs(await result), 240_000);
});

/** When a gallery was uploaded, in unix seconds: one hour per gallery ID,
 *  except that IDs from 820000 on went up ten times slower. */
const uploadSeconds = (id: number) =>
  1_700_000_000 +
  3600 * (id - 800_000) +
  (id >= 820_000 ? 32_400 * (id - 820_000) : 0);

async function pagedSearch(offset: number, limit: number, sort: string) {
  const response = await sendJson(api, "POST", "/doujin/search", {
    source: "nhentai",
    query: 'artist:"prolific"',
    sort,
    offset,
    limit,
  });
  assert.equal(response.status, 200, await response.clone().text());
  return (await response.json()) as {
    items: Array<{ galleryId: string }>;
    total: number;
  };
}

async function postJson(route: string, body: unknown): Promise<unknown> {
  const response = await sendJson(api, "POST", route, body);
  assert.equal(response.status, 200, await response.clone().text());
  return response.json();
}

/** The gallery IDs of one page of a Newest search, which carries no dates. */
async function newestPage(from: number, page: number): Promise<string[]> {
  const result = await nhentaiProvider.searchPage(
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

describe("nHentai paged search and upload date estimates", () => {
  const ARTIST = {
    id: 7100,
    type: "artist",
    name: "prolific",
    slug: "prolific",
  };
  const ENGLISH = {
    id: 9060,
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
  let detailRequestsList: number[];
  /** Answers a gallery detail request in place of the usual detail. */
  let detailAnswer: ((id: number) => Response) | null;

  beforeEach(() => {
    listingPages = [];
    searchRequests = 0;
    tagRequests = 0;
    detailRequestsList = [];
    detailAnswer = null;
    handler = (input) => {
      const url = new URL(input);
      if (url.pathname === "/api/v2/cdn")
        return jsonResponse({
          image_servers: ["https://i1.nhentai.net"],
          thumb_servers: ["https://t1.nhentai.net"],
        });
      if (url.pathname === "/api/v2/tags/artist/prolific")
        return jsonResponse(ARTIST);
      if (url.pathname === "/api/v2/tags/language/english")
        return jsonResponse(ENGLISH);
      const detailId = /^\/api\/v2\/galleries\/(\d+)$/.exec(url.pathname)?.[1];
      if (detailId) {
        const id = Number(detailId);
        detailRequestsList.push(id);
        return (
          detailAnswer?.(id) ??
          jsonResponse({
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
        return jsonResponse([ARTIST, ENGLISH, LATE_ARTIST]);
      }
      if (url.pathname === "/api/v2/galleries/tagged") {
        const page = Number(url.searchParams.get("page"));
        listingPages.push(page);
        return jsonResponse({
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
          return jsonResponse({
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
          return jsonResponse({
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
        return jsonResponse({
          result: [],
          num_pages: 0,
          per_page: 25,
          total: 0,
        });
      }
      return new Response("{}", { status: 404 });
    };
  });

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

    const [early] = (
      (await postJson("/doujin/search", search)) as { items: Row[] }
    ).items;
    assert.equal(tagRequests, 0, "the results don't wait for a tag lookup");
    assert.equal(early.title, "Late Work");
    assert.equal(early.detailsPending, true);
    assert.deepEqual([early.artists, early.tags], [[], []]);

    const details = (await postJson("/doujin/search/details", {
      source: "nhentai",
      galleryIds: [early.galleryId, "unknown"],
    })) as Row[];
    assert.equal(tagRequests, 1);
    assert.equal(details.length, 1, "an unknown gallery is left out");
    assert.deepEqual(details[0].artists, ["late"]);
    assert.equal(details[0].detailsPending, undefined);

    const [known] = (
      (await postJson("/doujin/search", search)) as { items: Row[] }
    ).items;
    assert.deepEqual(known.artists, ["late"], "known tags need no second step");
    assert.equal(known.detailsPending, undefined);
  });

  test("upload dates are estimated between a page's first and last gallery, and known dates are reused", async () => {
    const first = await newestPage(810_000, 1);
    const estimates = await estimate(first);
    assert.deepEqual(detailRequestsList, [810_000, 809_760]);
    assert.equal(estimates.size, 25);
    assert.equal(estimates.get("810000"), uploadSeconds(810_000) * 1000);
    assert.equal(estimates.get("809900"), uploadSeconds(809_900) * 1000);
    assert.equal(estimates.get("809760"), uploadSeconds(809_760) * 1000);

    detailRequestsList = [];
    const next = await estimate(await newestPage(810_000, 2));
    assert.deepEqual(
      detailRequestsList,
      [809_510],
      "the previous page's last gallery already covers the next page's start"
    );
    assert.equal(next.get("809750"), uploadSeconds(809_750) * 1000);

    detailRequestsList = [];
    await estimate(first);
    assert.deepEqual(detailRequestsList, [], "a repeated page needs no lookup");
  });

  test("a gallery opened earlier counts as a known date", async () => {
    await nhentaiProvider.getGallery("815000");
    detailRequestsList = [];
    await estimate(await newestPage(815_000, 1));
    assert.deepEqual(detailRequestsList, [814_760]);
  });

  test("a known date far from the page does not stand in for its own ends", async () => {
    await nhentaiProvider.getGallery("825000");
    await nhentaiProvider.getGallery("819000");
    detailRequestsList = [];
    const estimates = await estimate(await newestPage(822_000, 1));
    assert.deepEqual(detailRequestsList, [822_000, 821_760]);
    assert.equal(estimates.get("821900"), uploadSeconds(821_900) * 1000);
  });

  test("a date lookup nHentai refuses gives no estimates and is not repeated", async () => {
    for (const status of [404, 429, 500]) {
      detailRequestsList = [];
      detailAnswer = () => new Response("{}", { status });
      const estimates = await estimate(await newestPage(830_000, 1));
      assert.equal(estimates.size, 0);
      assert.deepEqual(detailRequestsList, [830_000], `HTTP ${status}`);
    }
  });

  test("no date lookup is sent when it could not finish in the caller's time", async () => {
    await nhentaiProvider.getGallery("839000");
    detailRequestsList = [];
    nhentaiRateLimits.intervalMs.gallery = 60_000;
    const estimates = await estimate(await newestPage(840_000, 1), {
      waitBudgetMs: 5_000,
    });
    assert.equal(estimates.size, 0);
    assert.deepEqual(detailRequestsList, []);
  });

  test("a refused date lookup slows the lookups after it", async () => {
    detailAnswer = () => new Response("{}", { status: 429 });
    const page = await newestPage(850_000, 1);
    await estimate(page);
    assert.equal(detailRequestsList.length, 1);
    // At its usual pace the pair would fit: one interval's wait, then another.
    nhentaiRateLimits.intervalMs.gallery = 1_000;
    await estimate(page, { waitBudgetMs: 2_500 });
    assert.equal(detailRequestsList.length, 1, "there is no time left for it");
  });
});
