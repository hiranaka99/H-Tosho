import assert from "node:assert/strict";
import crypto from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, mock, test, type TestContext } from "node:test";
import { scannedChapters } from "./helpers/kavita.js";

// Isolate the (lazily created) settings DB from any real data dir before the
// provider module (and its settings import) is loaded.
process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-hitomi-test-")
);

const { hitomiProvider } = await import("../src/downloader/hitomi.js");
const { ImagesGoneError } = await import("../src/downloader/types.js");
const { HttpStatusError } = await import("../src/lib/http.js");
const { hitomiDescriptor } =
  await import("../src/contracts/doujinProviders/hitomi.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings, setKavitaConnection } =
  await import("../src/services/settings.js");
const { compileHitomi, parseCommonQuery } =
  await import("../src/services/unifiedQuery.js");
const { initDb } = await import("../src/db/index.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { generateComicInfoXml } = await import("../src/downloader/comicinfo.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { listBetterEditionFinds, runBetterEditionSearch, seriesScope } =
  await import("../src/services/betterEditionSearch.js");
const { invalidateDuplicateLibrary, lookupLibraryMatches } =
  await import("../src/services/galleryDuplicates.js");

const API_BASE = "https://ltn.gold-usergeneratedcontent.net";
const VERSION = "v-test";

// ---------------------------------------------------------------------------
// Mock world
// ---------------------------------------------------------------------------
// One consistent world for every test in this file: the provider module caches
// the galleriesindex version on first use, so all searches resolve against the
// same B-tree root built below.
//
// "cat" → ids 101..108 (newest-first), types interleaved so image set / artist
// CG entries sit between kept ones:
//   101 doujinshi, 102 imageset, 103 artistcg, 104 manga,
//   105 doujinshi, 106 imageset, 107 doujinshi, 108 doujinshi
// "dog" → ids 201..230, every one an image set (type-heavy query).
// "loli" → two cat galleries (banned-tag tests).

const CAT_IDS = [101, 102, 103, 104, 105, 106, 107, 108];
const DOG_IDS = Array.from({ length: 30 }, (_, i) => 201 + i);
const LOLI_IDS = [105, 107];
const MOON_IDS = [101, 104, 108, 301];
const MANY_IDS = Array.from({ length: 1301 }, (_, index) => 40_001 + index);
/**
 * One artist's galleries, marked the ways the live site marks an edition
 * (probed 2026-12-02): by the `uncensored` tag, or only by a word in the
 * title. Hitomi has no `decensored` tag, and its keyword index reads titles
 * as well as tags.
 */
const EDITION_GALLERIES: Record<
  number,
  { title: string; language: string; tags: string[] }
> = {
  501: {
    title: "The Lantern Keeper",
    language: "korean",
    tags: ["uncensored"],
  },
  502: { title: "Moth and Flame [Uncensored]", language: "korean", tags: [] },
  503: { title: "Paper Boats (decensored)", language: "korean", tags: [] },
  504: { title: "Quiet Harbour", language: "korean", tags: ["stockings"] },
  505: { title: "Paper Boats (decensored)", language: "japanese", tags: [] },
};
const EDITION_IDS = Object.keys(EDITION_GALLERIES).map(Number);
const TYPE_BY_ID: Record<number, string> = Object.fromEntries([
  ...EDITION_IDS.map((id) => [id, "doujinshi"]),
  ...CAT_IDS.map((id) => [id, "doujinshi"]),
  [102, "imageset"],
  [103, "artistcg"],
  [104, "manga"],
  [106, "imageset"],
  ...DOG_IDS.map((id) => [id, "imageset"]),
  [301, "doujinshi"],
  ...MANY_IDS.map((id) => [id, "doujinshi"]),
  [40_026, "imageset"],
]);

function hashTerm(term: string): Uint8Array {
  return new Uint8Array(
    crypto.createHash("sha256").update(term, "utf8").digest().subarray(0, 4)
  );
}

function cmpBytes(a: Uint8Array, b: Uint8Array): number {
  for (let i = 0; i < Math.min(a.length, b.length); i++)
    if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
  return a.length - b.length;
}

const int32 = (v: number) => [
  (v >>> 24) & 0xff,
  (v >>> 16) & 0xff,
  (v >>> 8) & 0xff,
  v & 0xff,
];

/** B-tree node buffer: the given keys each with one data pointer. */
function btreeNodeBuffer(
  keys: Uint8Array[],
  datas: [number, number][]
): Buffer {
  const parts: number[] = [...int32(keys.length)];
  for (const key of keys) parts.push(...int32(4), ...key);
  parts.push(...int32(datas.length));
  for (const [off, len] of datas) {
    // uint64 BE offset (high word zero), int32 BE length.
    parts.push(0, 0, 0, 0, ...int32(off));
    parts.push(...int32(len));
  }
  for (let i = 0; i < 17; i++) parts.push(0, 0, 0, 0, 0, 0, 0, 0); // B+1 subnodes, all zero
  return Buffer.from(parts);
}

/** Big-endian int32 id list (the `.data` / `.nozomi` payload shape). */
function idsBuffer(ids: number[] | Int32Array): Buffer {
  const buf = Buffer.alloc(4 + ids.length * 4);
  buf.writeInt32BE(ids.length, 0);
  ids.forEach((id, i) => buf.writeInt32BE(id, 4 + i * 4));
  return buf;
}

const CAT_DATA_OFFSET = 1_000_000;
const DOG_DATA_OFFSET = 2_000_000;
const LOLI_DATA_OFFSET = 3_000_000;
const MOON_DATA_OFFSET = 4_000_000;
const BLUE_DATA_OFFSET = 5_000_000;
const MANY_DATA_OFFSET = 6_000_000;
const catData = idsBuffer(CAT_IDS);
const dogData = idsBuffer(DOG_IDS);
const loliData = idsBuffer(LOLI_IDS);
const moonData = idsBuffer(MOON_IDS);
const blueData = idsBuffer([101, 103]);
const manyData = idsBuffer(MANY_IDS);
// Descending, with 103 absent so this keyword narrows the ranked results.
const broadData = idsBuffer(
  Int32Array.from({ length: 150_000 }, (_, i) =>
    i < 102 ? i + 1 : i + 2
  ).toReversed()
);
const UNCENSORED_DATA_OFFSET = 7_000_000;
const DECENSORED_DATA_OFFSET = 8_000_000;
// The keyword index lists a tagged gallery under its tag's name too.
const uncensoredData = idsBuffer([501, 502]);
const decensoredData = idsBuffer([503, 505]);
// The `.data` file serves every term's id list; look it up by range offset.
const DATA_BY_OFFSET: Record<number, Buffer> = {
  [CAT_DATA_OFFSET]: catData,
  [DOG_DATA_OFFSET]: dogData,
  [LOLI_DATA_OFFSET]: loliData,
  [MOON_DATA_OFFSET]: moonData,
  [BLUE_DATA_OFFSET]: blueData,
  [MANY_DATA_OFFSET]: manyData,
  [UNCENSORED_DATA_OFFSET]: uncensoredData,
  [DECENSORED_DATA_OFFSET]: decensoredData,
  [9_000_000]: broadData,
};
const rootEntries = [
  { key: hashTerm("cat"), offset: CAT_DATA_OFFSET, data: catData },
  { key: hashTerm("dog"), offset: DOG_DATA_OFFSET, data: dogData },
  { key: hashTerm("loli"), offset: LOLI_DATA_OFFSET, data: loliData },
  { key: hashTerm("moon"), offset: MOON_DATA_OFFSET, data: moonData },
  { key: hashTerm("blue sky"), offset: BLUE_DATA_OFFSET, data: blueData },
  { key: hashTerm("many"), offset: MANY_DATA_OFFSET, data: manyData },
  { key: hashTerm("broad"), offset: 9_000_000, data: broadData },
  {
    key: hashTerm("uncensored"),
    offset: UNCENSORED_DATA_OFFSET,
    data: uncensoredData,
  },
  {
    key: hashTerm("decensored"),
    offset: DECENSORED_DATA_OFFSET,
    data: decensoredData,
  },
].toSorted((a, b) => cmpBytes(a.key, b.key));
const rootNodeBuffer = btreeNodeBuffer(
  rootEntries.map((e) => e.key),
  rootEntries.map((e) => [e.offset, e.data.length])
);

/** What every gallery's details list as its files, when a test sets it. */
let galleryFiles: Record<string, unknown>[] | null = null;

function galleryInfo(id: number): string {
  const edition = EDITION_GALLERIES[id];
  if (edition)
    return `var galleryinfo = ${JSON.stringify({
      id,
      title: edition.title,
      language: edition.language,
      type: TYPE_BY_ID[id],
      date: "2026-08-01 00:00:00",
      files: [{ name: "page1.jpg", hash: "ab".repeat(32), haswebp: 1 }],
      tags: edition.tags.map((tag) => ({ tag, url: `/tag/${tag}-all.html` })),
      artists: [{ artist: "lantern keeper" }],
    })};`;
  return `var galleryinfo = ${JSON.stringify({
    id,
    title: titleOverrides.get(id) ?? `Cat Gallery ${id}`,
    language: id === 301 ? "japanese" : "english",
    type: TYPE_BY_ID[id],
    date: id === 101 ? "2026-08-01" : "2026-08-01 00:00:00",
    files: galleryFiles ?? [
      { name: "page1.jpg", hash: "ab".repeat(32), haswebp: 1 },
    ],
    tags: tagOverrides.get(id) ?? [],
    artists: [],
    groups:
      id === 101
        ? [
            {
              group: "shirukke no ooi zakuro",
              url: "/group/shirukke-no-ooi-zakuro-all.html",
            },
          ]
        : [],
    ...detailOverrides.get(id),
  })};`;
}

// Trivial routing table satisfying loadGG's shape check (m/s functions, b string).
const ggJs = (base: string) =>
  `gg.m = function (g) { return 0; }; gg.s = function (h) { return "/p/"; }; gg.b = "${base}";`;
let servedGgJs = ggJs("base/");
/** Gallery ids whose detail request currently answers 500. */
const failingGalleries = new Set<number>();
/** Gallery titles changed upstream since a gallery was first served. */
const titleOverrides = new Map<number, string>();
/** Details that replace a gallery's own. */
const detailOverrides = new Map<number, Record<string, unknown>>();
/** Tags given to a gallery that has none of its own. */
const tagOverrides = new Map<number, { tag: string; female?: string }[]>();
/** While set, detail responses for the gallery ids it matches wait for its release. */
let galleryHold: {
  matches: (id: number) => boolean;
  released: Promise<void>;
} | null = null;

/** While set, keyword list (`.data`) requests wait for it, then answer 500. */
let keywordListFailure: Promise<void> | null = null;
/** `.nozomi` paths that currently fail: with this status, or (0) with no answer at all. */
const failingIndexes = new Map<string, number>();
/** While set, what the tag index answers instead of its one suggestion. */
let tagIndexAnswer: (() => Response) | null = null;

let fetchedUrls: string[] = [];
let servedVersion = VERSION;
const NOZOMI: Record<string, number[] | Int32Array> = {
  "/n/artist/evil-all.nozomi": [104],
  "/n/artist/lantern keeper-all.nozomi": EDITION_IDS,
  "/n/index-english.nozomi": [...CAT_IDS, ...DOG_IDS],
  "/n/index-korean.nozomi": [501, 502, 503, 504],
  "/n/index-japanese.nozomi": [301, 505],
  "/n/index-all.nozomi": [...CAT_IDS, ...DOG_IDS, 301, ...MANY_IDS],
  "/n/type/imageset-all.nozomi": [102, 106, ...DOG_IDS, 40_026],
  "/n/artist/sample group-all.nozomi": [104, 101, 108],
  // Language-scoped indexes: the namespaced list narrowed to one language.
  "/n/artist/sample group-english.nozomi": [104, 101, 108],
  "/n/artist/lantern keeper-korean.nozomi": [501, 502, 503, 504],
  "/n/tag/female:blue sky-all.nozomi": [101, 108],
  "/n/tag/female:blue sky-english.nozomi": [101, 108],
  // No gallery files "blue sky" as a plain tag: that list does not exist.
  "/n/tag/male:blue sky-all.nozomi": [103, 108],
  "/n/tag/male:blue sky-english.nozomi": [103, 108],
  "/n/tag/night-all.nozomi": [103, 104],
  "/n/tag/female:night-all.nozomi": [108],
  "/n/popular/year-english.nozomi": [108, 104, 105, 101, 107, 103, 102, 106],
  "/n/popular/month-english.nozomi": [103, 107, 101],
  "/n/popular/week-english.nozomi": [101, 104, 108],
  "/n/popular/today-english.nozomi": [107, 101],
  "/n/artist/popular/week/sample group-all.nozomi": [108, 101, 104],
  "/n/artist/popular/week/sample group-english.nozomi": [108, 101, 104],
  "/n/date/published-english.nozomi": [104, 108, 101, 107, 105, 103, 102, 106],
};

globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
  const url = String(input);
  fetchedUrls.push(url);
  if (url.includes("/galleriesindex/version"))
    return new Response(servedVersion);
  if (url.endsWith(".index")) return new Response(rootNodeBuffer);
  if (url.endsWith(".data")) {
    if (keywordListFailure) {
      await keywordListFailure;
      return new Response(null, { status: 500 });
    }
    const range = new Headers(init?.headers).get("Range") ?? "";
    const offset = Number(range.replace(/^bytes=/, "").split("-")[0]);
    return new Response(DATA_BY_OFFSET[offset] ?? Buffer.alloc(4));
  }
  // Matched before the `/n/` lists: the tag index spells a term one letter
  // per path segment.
  if (url.startsWith("https://tagindex.hitomi.la/"))
    return (
      tagIndexAnswer?.() ??
      new Response(JSON.stringify([["Sample Group", 42, "artist"]]))
    );
  if (url.includes("/n/")) {
    const nozomiPath = decodeURI(new URL(url).pathname);
    const failure = failingIndexes.get(nozomiPath);
    if (failure === 0) throw new TypeError("fetch failed");
    if (failure) return new Response(null, { status: failure });
    const ids = NOZOMI[nozomiPath];
    return ids
      ? new Response(idsBuffer(ids).subarray(4))
      : new Response(null, { status: 404 });
  }
  const gallery = /\/galleries\/(\d+)\.js$/.exec(url);
  if (gallery) {
    const id = Number(gallery[1]);
    if (!TYPE_BY_ID[id]) throw new Error(`Unexpected gallery fetch: ${url}`);
    if (galleryHold?.matches(id)) await galleryHold.released;
    if (failingGalleries.has(id)) return new Response(null, { status: 500 });
    return new Response(galleryInfo(id));
  }
  if (url.endsWith("/gg.js")) return new Response(servedGgJs);
  throw new Error(`Unexpected fetch: ${url}`);
}) as typeof fetch;

// Each test runs on its own clock, a day after the previous one, so nothing the
// provider remembers from one test (gallery details, indexes, routing) carries
// into the next. Tests that move time further mock Date.now on top of this.
const realNow = Date.now.bind(Date);
let clockOffset = 0;
beforeEach(() => {
  fetchedUrls = [];
  servedGgJs = ggJs("base/");
  failingGalleries.clear();
  titleOverrides.clear();
  detailOverrides.clear();
  galleryFiles = null;
  tagOverrides.clear();
  galleryHold = null;
  keywordListFailure = null;
  failingIndexes.clear();
  tagIndexAnswer = null;
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER });
  clockOffset += 24 * 60 * 60_000;
  mock.method(Date, "now", () => realNow() + clockOffset);
});
afterEach(() => mock.restoreAll());

/** The gallery ids whose details were requested since the last reset. */
function detailRequests(): number[] {
  return fetchedUrls
    .map((url) => /\/galleries\/(\d+)\.js$/.exec(url)?.[1])
    .filter((id): id is string => !!id)
    .map(Number)
    .toSorted((a, b) => a - b);
}

/** Holds the detail responses of matching galleries until the returned release is called. */
function holdGalleryDetails(matches: (id: number) => boolean = () => true) {
  let release!: () => void;
  const released = new Promise<void>((resolve) => (release = resolve));
  galleryHold = { matches, released };
  return release;
}

/** Waits (up to a second) for at least `count` gallery detail requests; returns how many were made. */
async function untilDetailRequests(count: number): Promise<number> {
  const deadline = realNow() + 1_000;
  while (detailRequests().length < count && realNow() < deadline)
    await new Promise((resolve) => setTimeout(resolve, 5));
  return detailRequests().length;
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

test("gallery details retain Hitomi group objects for circle display and ComicInfo metadata", async () => {
  const gallery = await hitomiProvider.getGallery("101");
  assert.deepEqual(gallery.groups, ["shirukke no ooi zakuro"]);
});

/** Where Hitomi serves the small thumbnail of a page whose hash ends in "c". */
const smallThumbnail = (hash: string) =>
  `https://tn.gold-usergeneratedcontent.net/webpsmallsmalltn/c/${hash.slice(-3, -1)}/${hash}.webp`;

test("a gallery's small pages come from one details request, with the page sizes Hitomi states", async () => {
  const hashes = ["1", "2", "3"].map((digit) => `${"0".repeat(61)}${digit}bc`);
  galleryFiles = [
    { name: "1.jpg", hash: hashes[0], haswebp: 1, width: 1280, height: 1810 },
    { name: "2.jpg", hash: hashes[1], hasavif: 1, width: 2560, height: 1810 },
    { name: "3.jpg", hash: hashes[2] },
  ];
  fetchedUrls = [];

  const pages = await hitomiProvider.getSmallPages!("101");

  assert.deepEqual(pages, [
    { url: smallThumbnail(hashes[0]), pageSize: { width: 1280, height: 1810 } },
    { url: smallThumbnail(hashes[1]), pageSize: { width: 2560, height: 1810 } },
    { url: smallThumbnail(hashes[2]) },
  ]);
  assert.equal(fetchedUrls.length, 1);
});

test("a search result states the typical size of its pages from the details it already read", async () => {
  const hash = "ab".repeat(32);
  const page = (width?: number, height?: number) => ({
    name: "page.jpg",
    hash,
    haswebp: 1,
    width,
    height,
  });
  // A small credits page and a spread don't move it, and a page of unknown size doesn't count.
  galleryFiles = [
    page(2560, 1810),
    page(1280, 1810),
    page(1280, 1811),
    page(400, 300),
    page(),
  ];
  const { items } = await hitomiProvider.searchPage!("cat", 0, 1);
  assert.deepEqual(items[0].pageSize, { width: 1280, height: 1810 });
  // Each gallery's details are read once, as any search does.
  const details = fetchedUrls.filter((url) => url.includes("/galleries/"));
  assert.equal(new Set(details).size, details.length);
});

test("a search result states no page size when Hitomi states none", async () => {
  galleryFiles = [
    { name: "1.jpg", hash: "ab".repeat(32), haswebp: 1 },
    { name: "2.jpg", hash: "ab".repeat(32), haswebp: 1, width: 0, height: 0 },
  ];
  const { items } = await hitomiProvider.searchPage!("cat", 0, 1);
  assert.ok(!("pageSize" in items[0]));
});

test("a gallery with no pages, one that is gone, and a cancelled request give no small pages", async () => {
  galleryFiles = [];
  await assert.rejects(hitomiProvider.getSmallPages!("101"), ImagesGoneError);
  const answering = globalThis.fetch;
  for (const [status, expected] of [
    [404, ImagesGoneError],
    [503, HttpStatusError],
  ] as const) {
    globalThis.fetch = async () => new Response("", { status });
    await assert.rejects(hitomiProvider.getSmallPages!("101"), expected);
  }
  globalThis.fetch = answering;
  const release = holdGalleryDetails();
  const controller = new AbortController();
  const pages = hitomiProvider.getSmallPages!("101", controller.signal);
  controller.abort(new Error("Cancelled"));
  await assert.rejects(pages, /Cancelled/);
  release();
});

test("every tag of a Hitomi gallery is listed with one request, and one that is gone is told from an outage", async (t) => {
  const names = Array.from({ length: 45 }, (_, index) => `tag ${index + 1}`);
  const answering = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = answering;
  });
  let sent = 0;
  let body = `var galleryinfo = ${JSON.stringify({
    tags: [...names, "uncensored"].map((tag) => ({ tag })),
  })}`;
  let status = 200;
  globalThis.fetch = async () => {
    sent++;
    return new Response(body, { status });
  };
  assert.deepEqual(await hitomiProvider.getGalleryTags!("101"), [
    ...names,
    "uncensored",
  ]);
  assert.equal(sent, 1);

  body = "var galleryinfo = {}";
  await assert.rejects(
    hitomiProvider.getGalleryTags!("101"),
    (error) => !(error instanceof ImagesGoneError)
  );
  for (const [code, expected] of [
    [404, ImagesGoneError],
    [503, HttpStatusError],
  ] as const) {
    status = code;
    await assert.rejects(hitomiProvider.getGalleryTags!("101"), expected);
  }
});

// Every accepted link shape is covered by the descriptor contract suite; these
// check that lookup and search take the direct path for an ID and for a link.
for (const input of [
  "101",
  "https://hitomi.la/doujinshi/123-example-english-101.html?x=1",
]) {
  test(`direct Hitomi lookup and paged search accept ${input}`, async () => {
    const gallery = await hitomiProvider.getGallery(input);
    assert.equal(gallery.galleryId, "101");
    const results = await hitomiProvider.search(input);
    assert.deepEqual(
      results.map((item) => item.galleryId),
      ["101"]
    );
    const page = await hitomiProvider.searchPage!(input, 0, 25);
    assert.equal(page.total, 1);
    assert.deepEqual(
      page.items.map((item) => item.galleryId),
      ["101"]
    );
    assert.deepEqual(
      (await hitomiProvider.searchPage!(input, 25, 25)).items,
      []
    );
    assert.ok(
      !fetchedUrls.some(
        (url) => url.includes("/galleriesindex/") || url.includes("/n/")
      )
    );
  });
}
test("Hitomi lookup rejects a link that is not a Hitomi gallery without fetching", async () => {
  await assert.rejects(
    hitomiProvider.getGallery("https://hitomi.la.evil.test/reader/101.html"),
    /Could not parse/
  );
  assert.deepEqual(fetchedUrls, []);
});

test("search omits image set galleries but keeps artist CG, backfilling to the limit", async () => {
  const results = await hitomiProvider.search("cat", 5);

  // Image sets (102, 106) are dropped; later candidates backfill so the result
  // still reaches the requested limit. Artist CG (103) is a normal search hit.
  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["101", "103", "104", "105", "107"]
  );
  assert.equal(results[0].uploadedAt, "2026-08-01T00:00:00.000Z");
  for (const id of [102, 106]) {
    // Fetched to learn the type, but never surfaced.
    assert.ok(
      fetchedUrls.some((u) => u.endsWith(`/galleries/${id}.js`)),
      `expected a lookup for ${id}`
    );
    assert.ok(!results.some((r) => r.galleryId === String(id)));
  }
});

test("search keeps index order when the limit exceeds the kept galleries", async () => {
  const results = await hitomiProvider.search("cat", 24);
  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["101", "103", "104", "105", "107", "108"]
  );
});

test("search honors excludeTypes, dropping artist CG galleries like the recommendations engine does", async () => {
  const results = await hitomiProvider.search("cat", 5, undefined, {
    excludeTypes: ["artistcg"],
  });

  // Excluded types (102, 103, 106) are dropped; later candidates backfill so
  // the result still reaches the requested limit.
  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["101", "104", "105", "107", "108"]
  );
  for (const id of [102, 103, 106]) {
    // Fetched to learn the type, but never surfaced.
    assert.ok(
      fetchedUrls.some((u) => u.endsWith(`/galleries/${id}.js`)),
      `expected a lookup for ${id}`
    );
    assert.ok(!results.some((r) => r.galleryId === String(id)));
  }
});

test("search honors skip, sampling a later slice of the ranking without hydrating skipped ids", async () => {
  const results = await hitomiProvider.search("cat", 3, undefined, { skip: 2 });

  // The ranking is [101..108]; skipping two leading positions starts at 103
  // (102 is an image set that would be dropped anyway). Kept order preserved.
  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["103", "104", "105"]
  );
  assert.ok(
    !fetchedUrls.some((u) => u.endsWith("/galleries/101.js")),
    "skipped ids must not be hydrated"
  );
});

test("search bounds the hydration scan at 4x the limit on type-heavy queries", async () => {
  const results = await hitomiProvider.search("dog", 5);

  assert.equal(results.length, 0);
  // 30 candidate ids, but only target*4 = 20 lookups may run.
  const galleryLookups = fetchedUrls.filter((u) =>
    /\/galleries\/\d+\.js$/.test(u)
  );
  assert.equal(galleryLookups.length, 20);
});

test("search excludes galleries carrying a configured banned tag", async () => {
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, hitomiBannedTags: ["loli"] });
  const results = await hitomiProvider.search("cat", 24);

  // 105 and 107 carry the banned "loli" tag; they are dropped before
  // hydration, so no gallery lookup for them is even issued.
  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["101", "103", "104", "108"]
  );
  for (const id of [105, 107]) {
    assert.ok(
      !fetchedUrls.some((u) => u.endsWith(`/galleries/${id}.js`)),
      `banned ${id} must not be hydrated`
    );
  }
});

test("searching a banned tag explicitly still returns its galleries", async () => {
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, hitomiBannedTags: ["loli"] });
  const results = await hitomiProvider.search("loli", 24);

  // The query names the banned tag verbatim — an explicit request that skips
  // the exclusion, so its galleries surface normally.
  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["105", "107"]
  );
});

test("search excludes galleries matching a namespaced banned tag via nozomi", async () => {
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    hitomiBannedTags: ["artist:evil"],
  });
  const results = await hitomiProvider.search("cat", 24);

  // The ban resolves through the artist nozomi filter (104 flagged), so only
  // that gallery is dropped — unlike a plain keyword, which matches any field.
  assert.ok(fetchedUrls.includes(`${API_BASE}/n/artist/evil-all.nozomi`));
  assert.deepEqual(
    results.map((r) => r.galleryId),
    ["101", "103", "105", "107", "108"]
  );
});

// Ordered expectations derived from the official results.js/search.js algorithm.
for (const { query, sort, expected } of [
  { query: "CAT -loli", expected: [101, 103, 104, 108] },
  { query: "cat moon", expected: [101, 104, 108] },
  { query: "cat OR moon", expected: [101, 103, 104, 105, 107, 108] },
  { query: "cat or dog moon or loli", expected: [101, 104, 105, 107, 108] },
  { query: "-dog", expected: [101, 103, 104, 105, 107, 108] },
  { query: "cat —artist:evil", expected: [101, 103, 105, 107, 108] },
  { query: "blue_sky", expected: [101, 103] },
  { query: "female:blue_sky", expected: [101, 108] },
  { query: "moon", expected: [101, 104, 108] },
  { query: "moon language:japanese", expected: [301] },
  { query: "artist:sample_group cat", expected: [104, 101, 108] },
  {
    query: "cat orderbydirection:ascending",
    expected: [108, 107, 105, 104, 103, 101],
  },
  { query: "cat orderby:popular", expected: [108, 104, 105, 101, 107, 103] },
  { query: "cat sortby:popularity sortbykey:month", expected: [103, 107, 101] },
  {
    query: "artist:sample_group cat orderby:popular orderbykey:week",
    expected: [108, 101, 104],
  },
  {
    query: "artist:sample_group cat",
    sort: "popular-week" as const,
    expected: [108, 101, 104],
  },
  { query: "cat", sort: "popular-month" as const, expected: [103, 107, 101] },
  {
    query: "cat orderby:datepublished",
    expected: [104, 108, 101, 107, 105, 103],
  },
  {
    query: "cat",
    sort: "date-published" as const,
    expected: [104, 108, 101, 107, 105, 103],
  },
  { query: "cat orderby:popular orderbykey:missing", expected: [] },
]) {
  test(`official query semantics: ${query}${sort ? ` (${sort})` : ""}`, async () => {
    const results = await hitomiProvider.search(query, 24, sort);
    assert.deepEqual(
      results.map((result) => Number(result.galleryId)),
      expected
    );
  });
}

// ---------------------------------------------------------------------------
// Language folding
// ---------------------------------------------------------------------------

/** The `.nozomi` paths requested since the last reset. */
function nozomiRequests(): string[] {
  return fetchedUrls
    .filter((url) => url.includes("/n/"))
    .map((url) => decodeURI(new URL(url).pathname));
}

test("a namespaced search with one language reads that language's list of the namespace, not the language index", async () => {
  const results = await hitomiProvider.search(
    "artist:sample_group language:english",
    24
  );
  assert.deepEqual(
    results.map((result) => Number(result.galleryId)),
    [104, 101, 108]
  );
  assert.ok(
    nozomiRequests().includes("/n/artist/sample group-english.nozomi"),
    "the language-scoped artist list is read"
  );
  assert.ok(
    !nozomiRequests().includes("/n/index-english.nozomi"),
    "the language index is not downloaded"
  );
});

// The artist's Korean editions; 505 is their Japanese edition.
const LANTERN_KEEPER_KOREAN = [501, 502, 503, 504];

test("folding the language returns what intersecting with the language index returns", async () => {
  const results = await hitomiProvider.search(
    "artist:lantern_keeper language:korean",
    24
  );
  assert.deepEqual(
    results.map((result) => Number(result.galleryId)),
    LANTERN_KEEPER_KOREAN
  );
  assert.ok(
    nozomiRequests().includes("/n/artist/lantern keeper-korean.nozomi")
  );
  assert.ok(!nozomiRequests().includes("/n/index-korean.nozomi"));
});

for (const { query, expected, languageIndexes } of [
  {
    query: "artist:lantern_keeper language:korean language:korean",
    expected: LANTERN_KEEPER_KOREAN,
    languageIndexes: ["korean"],
  },
  {
    query: "artist:lantern_keeper language:korean -language:japanese",
    expected: LANTERN_KEEPER_KOREAN,
    languageIndexes: ["korean", "japanese"],
  },
  {
    query: "artist:lantern_keeper language:korean or language:japanese",
    expected: [...LANTERN_KEEPER_KOREAN, 505],
    languageIndexes: ["korean", "japanese"],
  },
]) {
  test(`a language that cannot fold still intersects the language index: ${query}`, async () => {
    const results = await hitomiProvider.search(query, 24);
    assert.deepEqual(
      results.map((result) => Number(result.galleryId)),
      expected
    );
    const requested = nozomiRequests();
    assert.ok(requested.includes("/n/artist/lantern keeper-all.nozomi"));
    for (const language of languageIndexes)
      assert.ok(requested.includes(`/n/index-${language}.nozomi`), language);
    assert.ok(
      !requested.some((nozomi) =>
        /^\/n\/artist\/.*-(korean|japanese)\.nozomi$/.test(nozomi)
      ),
      "no language-scoped artist list is read"
    );
  });
}

// OR groups keep the ranking order of the search's own list, whether their
// branches share galleries or not, and whatever the branch kinds (keyword
// lists or namespaced `.nozomi` lists).
for (const { query, expected } of [
  { query: "blue_sky OR loli", expected: [101, 103, 105, 107] },
  { query: "female:blue_sky OR loli", expected: [101, 105, 107, 108] },
  {
    query: "cat OR blue_sky OR moon",
    expected: [101, 103, 104, 105, 107, 108],
  },
  {
    query: "blue_sky OR loli orderbydirection:ascending",
    expected: [107, 105, 103, 101],
  },
  { query: "artist:sample_group blue_sky OR loli", expected: [101] },
  {
    query: "artist:sample_group blue_sky OR female:blue_sky",
    expected: [101, 108],
  },
  { query: "artist:sample_group many OR dog", expected: [] },
  { query: "blue_sky or loli female:blue_sky or moon", expected: [101] },
  { query: "loli or moon cat or blue_sky -moon", expected: [105, 107] },
]) {
  test(`OR union: ${query}`, async () => {
    const results = await hitomiProvider.search(query, 24);
    assert.deepEqual(
      results.map((result) => Number(result.galleryId)),
      expected
    );
  });
}

test("a search page gives every title, tag and name on request, beyond the short lists cards show", async () => {
  const tags = Array.from({ length: 30 }, (_, i) => `tag ${i}`);
  detailOverrides.set(101, {
    title: "Moon Story",
    japanese_title: "月の物語",
    tags: tags.map((tag) => ({ tag, female: "1", male: "" })),
    parodys: [{ parody: "paper harbour" }],
    characters: [{ character: "lumi" }],
    artists: [{ artist: "lantern keeper" }],
    groups: [{ group: "night press" }],
  });
  const query = "artist:sample_group blue_sky";
  const { items } = await hitomiProvider.searchPage!(query, 0, 25, "default", {
    searchText: true,
  });
  assert.equal(items[0].tags.length, 24, "the card's own tags stay short");
  assert.deepEqual(items[0].searchText, [
    "Moon Story",
    "月の物語",
    ...tags,
    "paper harbour",
    "lumi",
    "lantern keeper",
    "night press",
  ]);

  const plain = await hitomiProvider.searchPage!(query, 0, 25);
  assert.equal(plain.items[0].searchText, undefined);
});

// An All sources `tag:` filter as Hitomi runs it: any of a tag's three lists.
for (const { query, expected } of [
  { query: 'tag:"blue sky"', expected: [101, 103, 108] },
  { query: 'tag:"blue sky" cat', expected: [101, 103, 108] },
  { query: 'tag:"blue sky" moon', expected: [101, 108] },
  { query: 'tag:"blue sky" tag:night', expected: [103, 108] },
  { query: 'artist:"sample group" tag:"blue sky"', expected: [101, 108] },
  { query: 'tag:"blue sky" -female:night', expected: [101, 103] },
  { query: 'cat -tag:"blue sky"', expected: [104, 105, 107] },
  { query: 'male:"blue sky"', expected: [103, 108] },
  { query: 'language:korean tag:"blue sky"', expected: [] },
]) {
  test(`an All sources tag filter finds the right galleries: ${query}`, async () => {
    const results = await hitomiProvider.search(
      compileHitomi(parseCommonQuery(query).query!).query,
      24
    );
    assert.deepEqual(
      results
        .map((result) => Number(result.galleryId))
        .toSorted((a, b) => a - b),
      expected
    );
  });
}

test("random ordering preserves the filtered gallery set", async () => {
  const results = await hitomiProvider.search("cat -loli orderby:random", 24);
  assert.deepEqual(
    results.map((result) => Number(result.galleryId)).toSorted((a, b) => a - b),
    [101, 103, 104, 108]
  );
});

test("autocomplete scopes namespaces and encodes multi-word prefixes like the website", async () => {
  const suggestions = await hitomiProvider.suggest!("-artist:sample_gr");
  assert.ok(
    fetchedUrls.includes(
      "https://tagindex.hitomi.la/artist/s/a/m/p/l/e/_/g/r.json"
    )
  );
  assert.equal(suggestions[0].filter, "artist:Sample_Group");
  await hitomiProvider.suggest!("artist:");
  assert.ok(fetchedUrls.includes("https://tagindex.hitomi.la/artist.json"));
});

test("sort autocomplete offers the website periods in popularity context", async () => {
  const suggestions = await hitomiProvider.suggest!(
    "orderbykey:",
    10,
    "cat orderby:popular orderbykey:"
  );
  assert.deepEqual(
    suggestions.map((suggestion) => suggestion.filter),
    [
      "orderbykey:today",
      "orderbykey:week",
      "orderbykey:month",
      "orderbykey:year",
    ]
  );
  assert.equal(fetchedUrls.length, 0);
});

test("keyword index versions refresh and concurrent gallery hydration shares one routing request", async (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 60_000);
  servedVersion = "v-refreshed";
  const results = await hitomiProvider.search("cat", 24);
  assert.equal(results.length, 6);
  assert.ok(fetchedUrls.some((url) => url.includes("/galleriesindex/version")));
  assert.ok(
    fetchedUrls.some((url) => url.endsWith("/galleries.v-refreshed.index"))
  );
  assert.equal(fetchedUrls.filter((url) => url.endsWith("/gg.js")).length, 1);
});

test("ranking indexes and the keyword index version are reused for 3 minutes and fetched again by 5", async (t) => {
  await hitomiProvider.search("cat", 24);
  const start = Date.now();
  const downloads = () => ({
    rankingIndex: nozomiRequests().includes("/n/index-english.nozomi"),
    indexVersion: fetchedUrls.some((url) =>
      url.includes("/galleriesindex/version")
    ),
  });

  t.mock.method(Date, "now", () => start + 3 * 60_000 - 1_000);
  fetchedUrls = [];
  await hitomiProvider.search("cat", 24);
  assert.deepEqual(downloads(), { rankingIndex: false, indexVersion: false });

  t.mock.method(Date, "now", () => start + 5 * 60_000);
  fetchedUrls = [];
  await hitomiProvider.search("cat", 24);
  assert.deepEqual(downloads(), { rankingIndex: true, indexVersion: true });
});

test("search pages count and skip image sets before slicing the ranking", async () => {
  const first = await hitomiProvider.searchPage!("cat", 0, 3);
  const second = await hitomiProvider.searchPage!("cat", 3, 3);
  assert.equal(first.total, 6);
  assert.equal(second.total, 6);
  assert.deepEqual(
    first.items.map((item) => Number(item.galleryId)),
    [101, 103, 104]
  );
  assert.deepEqual(
    second.items.map((item) => Number(item.galleryId)),
    [105, 107, 108]
  );
  assert.ok(
    !fetchedUrls.some((url) => /\/galleries\/(102|106)\.js$/.test(url))
  );
});

test("search pages can browse beyond 1000 matches and hydrate only the requested page", async () => {
  const result = await hitomiProvider.searchPage!(
    "many language:all",
    1100,
    25
  );
  const expected = MANY_IDS.filter((id) => id !== 40_026).slice(1100, 1125);
  assert.equal(result.total, 1300);
  assert.deepEqual(
    result.items.map((item) => Number(item.galleryId)),
    expected
  );
  assert.equal(
    fetchedUrls.filter((url) => /\/galleries\/\d+\.js$/.test(url)).length,
    25
  );
});

test("paged totals retain configured bans and out-of-range pages stay empty", async () => {
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, hitomiBannedTags: ["loli"] });
  const result = await hitomiProvider.searchPage!("cat", 99, 25);
  assert.equal(result.total, 4);
  assert.deepEqual(result.items, []);
});

test("random search pages share one ranking snapshot without duplicates or gaps", async () => {
  const first = await hitomiProvider.searchPage!("cat", 0, 2, "random");
  const second = await hitomiProvider.searchPage!("cat", 2, 4, "random");
  const again = await hitomiProvider.searchPage!("cat", 0, 2, "random");
  assert.deepEqual(
    again.items.map((item) => item.galleryId),
    first.items.map((item) => item.galleryId)
  );
  assert.deepEqual(
    [...first.items, ...second.items]
      .map((item) => Number(item.galleryId))
      .toSorted((a, b) => a - b),
    [101, 103, 104, 105, 107, 108]
  );
});

test("search filters excludeIds before hydration, wraps skip on small pools, and honors opts.language", async (t) => {
  const excluded = await hitomiProvider.search("cat", 3, undefined, {
    excludeIds: new Set([101, 103]),
  });
  assert.deepEqual(
    excluded.map((r) => r.galleryId),
    ["104", "105", "107"]
  );
  assert.ok(
    !fetchedUrls.some(
      (u) => u.endsWith("/galleries/101.js") || u.endsWith("/galleries/103.js")
    ),
    "excluded IDs must not be hydrated"
  );

  fetchedUrls = [];
  const wrapped = await hitomiProvider.search("cat", 4, undefined, {
    skip: 20,
    wrapSkip: true,
  });
  assert.ok(
    wrapped.length >= 3,
    "wrapSkip must keep small pools populated instead of returning empty"
  );

  fetchedUrls = [];
  // Step past the short ranking-index cache so the language index is refetched.
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 5 * 60_000);
  const jp = await hitomiProvider.search("moon", 10, undefined, {
    language: "japanese",
  });
  assert.deepEqual(
    jp.map((r) => r.galleryId),
    ["301"]
  );
  assert.ok(fetchedUrls.includes(`${API_BASE}/n/index-japanese.nozomi`));
});

test("ranking indexes are cached briefly and reordering never mutates the cached copy", async () => {
  const first = await hitomiProvider.search("cat", 24);
  fetchedUrls = [];
  const ascending = await hitomiProvider.search(
    "cat orderbydirection:ascending",
    24
  );
  const shuffled = await hitomiProvider.search("cat orderby:random", 24);
  const again = await hitomiProvider.search("cat", 24);
  assert.ok(
    !fetchedUrls.some((url) => url.endsWith("/n/index-english.nozomi")),
    "a fresh ranking index is served from the cache"
  );
  assert.deepEqual(
    ascending.map((r) => r.galleryId),
    first.map((r) => r.galleryId).toReversed()
  );
  assert.deepEqual(
    shuffled.map((r) => r.galleryId).toSorted(),
    first.map((r) => r.galleryId).toSorted()
  );
  assert.deepEqual(
    again.map((r) => r.galleryId),
    first.map((r) => r.galleryId)
  );
});

test("large keyword and tag intersections preserve ranked pages across OR, exclusions and bans", async (t) => {
  const sparse = Int32Array.from({ length: 150_000 }, (_, i) => i + 1);
  sparse[0] = 2_147_483_647;
  sparse[104] = 2_000_000_000; // no 105
  NOZOMI["/n/tag/sparse-all.nozomi"] = sparse;
  NOZOMI["/n/tag/ranked-english.nozomi"] = [
    108, 104, 102, 105, 107, 103, 40_032, 301, 101, 106,
  ];
  NOZOMI["/n/tag/blocked-all.nozomi"] = [107, 200_000];
  t.after(() => {
    delete NOZOMI["/n/tag/sparse-all.nozomi"];
    delete NOZOMI["/n/tag/ranked-english.nozomi"];
    delete NOZOMI["/n/tag/blocked-all.nozomi"];
  });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    hitomiBannedTags: ["broad tag:blocked"],
  });
  const query =
    "tag:ranked broad tag:sparse cat or many -artist:evil language:english";
  const first = await hitomiProvider.searchPage!(query, 0, 2);
  const last = await hitomiProvider.searchPage!(query, 2, 2);
  assert.equal(first.total, 3);
  assert.deepEqual(
    first.items.map((row) => row.galleryId),
    ["108", "40032"]
  );
  assert.deepEqual(
    last.items.map((row) => row.galleryId),
    ["101"]
  );
});

test("a recently reused ranking survives tag index eviction", async (t) => {
  const transient = Int32Array.from({ length: 1_500_000 }, (_, i) => i + 1);
  NOZOMI["/n/tag/first-english.nozomi"] = transient;
  NOZOMI["/n/tag/second-english.nozomi"] = transient;
  t.after(() => {
    delete NOZOMI["/n/tag/first-english.nozomi"];
    delete NOZOMI["/n/tag/second-english.nozomi"];
  });
  await hitomiProvider.search("cat");
  await hitomiProvider.search("tag:first cat");
  await hitomiProvider.search("moon");
  await hitomiProvider.search("tag:second cat");
  await hitomiProvider.search("cat");
  assert.equal(
    fetchedUrls.filter((url) => url.endsWith("/n/index-english.nozomi")).length,
    1
  );
});

async function searchWithBans(...hitomiBannedTags: string[]) {
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, hitomiBannedTags });
  const rows = await hitomiProvider.search("cat");
  return rows.map((row) => Number(row.galleryId));
}

test("bans above two million IDs still apply together but evicted lists must be read again", async (t) => {
  const first = Int32Array.from({ length: 1_000_001 }, (_, i) => i + 10_000);
  first[0] = 101;
  const second = first.slice();
  second[0] = 103;
  NOZOMI["/n/tag/one-all.nozomi"] = first;
  NOZOMI["/n/tag/two-all.nozomi"] = second;
  t.after(() => {
    delete NOZOMI["/n/tag/one-all.nozomi"];
    delete NOZOMI["/n/tag/two-all.nozomi"];
  });
  await searchWithBans("tag:one");
  assert.deepEqual(
    await searchWithBans("tag:one", "tag:two"),
    [104, 105, 107, 108]
  );
  // Expire the upstream list cache without changing the galleries index version.
  clockOffset += 5 * 60_000;
  fetchedUrls = [];
  assert.deepEqual(
    await searchWithBans("tag:one", "artist:evil"),
    [103, 105, 107, 108]
  );
  assert.ok(fetchedUrls.some((url) => url.endsWith("/n/tag/one-all.nozomi")));
});

test("merged ban sets are reused across searches without re-resolving entries", async () => {
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    hitomiBannedTags: ["artist:evil", "loli"],
  });
  const first = await hitomiProvider.search("cat", 24);
  fetchedUrls = [];
  const second = await hitomiProvider.search("cat", 24);
  assert.deepEqual(
    second.map((r) => r.galleryId),
    first.map((r) => r.galleryId)
  );
  assert.ok(
    !second.some((r) => r.galleryId === "104"),
    "the namespaced ban still applies"
  );
  assert.ok(
    !fetchedUrls.some((url) => url.includes("/n/artist/evil-all.nozomi")),
    "cached bans are not re-resolved"
  );
  assert.equal(
    fetchedUrls.filter((url) => url.endsWith(".data")).length,
    0,
    "neither the bans nor the searched keyword read the data file again"
  );
});

// ---------------------------------------------------------------------------
// Remembered gallery details
// ---------------------------------------------------------------------------

test("a repeat or overlapping search fetches no gallery details already seen", async () => {
  const first = await hitomiProvider.search("cat", 3);
  assert.deepEqual(
    first.map((r) => r.galleryId),
    ["101", "103", "104"]
  );
  const seen = detailRequests();

  fetchedUrls = [];
  const repeat = await hitomiProvider.search("cat", 3);
  assert.deepEqual(repeat, first);
  assert.deepEqual(detailRequests(), [], "a repeat search fetches no details");

  fetchedUrls = [];
  const wider = await hitomiProvider.search("cat", 24);
  assert.deepEqual(
    wider.map((r) => r.galleryId),
    ["101", "103", "104", "105", "107", "108"]
  );
  assert.deepEqual(
    detailRequests(),
    CAT_IDS.filter((id) => !seen.includes(id)),
    "an overlapping search fetches only galleries it has not seen"
  );

  fetchedUrls = [];
  const pages = [
    await hitomiProvider.searchPage!("cat", 0, 3),
    await hitomiProvider.searchPage!("cat", 3, 3),
    await hitomiProvider.searchPage!("cat", 0, 3),
  ];
  assert.deepEqual(
    pages.flatMap((page) => page.items.map((item) => item.galleryId)),
    ["101", "103", "104", "105", "107", "108", "101", "103", "104"]
  );
  assert.deepEqual(pages[0].items, first);
  assert.deepEqual(
    detailRequests(),
    [],
    "search pages and paging back reuse the details searches saw"
  );
});

const cover = (base: string) =>
  `https://w1.gold-usergeneratedcontent.net/${base}/p//${"ab".repeat(32)}.webp`;

test("the image routing script cannot reach the server's own globals", async () => {
  // What a script reaches through an object: this side's `process` when the
  // object was made on this side, nothing when it is the script's own.
  servedGgJs = `'use strict';
    var reach = function (from) {
      try {
        return typeof from.constructor.constructor("return process")();
      } catch (e) {
        return "nothing";
      }
    };
    gg = {
      m: function (g) { return 0; },
      s: function (h) { return "/p/"; },
      b: reach(gg) + "-" + reach(this) + "/"
    };`;
  const gallery = await hitomiProvider.getGallery("101");
  assert.match(gallery.pages[0], /\/nothing-nothing\//);
});

test("remembered galleries get cover URLs from the current image routing", async (t) => {
  const first = await hitomiProvider.search("cat", 3);
  assert.ok(first.every((r) => r.coverUrl === cover("base/")));

  // gg.js rotates its base path; step past its short routing cache.
  servedGgJs = ggJs("rotated/");
  const now = Date.now();
  t.mock.method(Date, "now", () => now + 60_000);
  fetchedUrls = [];
  const again = await hitomiProvider.search("cat", 3);
  assert.deepEqual(detailRequests(), []);
  assert.deepEqual(
    again.map((r) => r.galleryId),
    first.map((r) => r.galleryId)
  );
  for (const result of again) assert.equal(result.coverUrl, cover("rotated/"));
});

test("a newly banned tag or excluded gallery type excludes remembered galleries", async () => {
  const all = await hitomiProvider.search("cat", 24);
  assert.deepEqual(
    all.map((r) => r.galleryId),
    ["101", "103", "104", "105", "107", "108"]
  );

  fetchedUrls = [];
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, hitomiBannedTags: ["loli"] });
  const banned = await hitomiProvider.search("cat", 24);
  assert.deepEqual(
    banned.map((r) => r.galleryId),
    ["101", "103", "104", "108"]
  );
  const bannedPage = await hitomiProvider.searchPage!("cat", 0, 25);
  assert.deepEqual(
    bannedPage.items.map((r) => r.galleryId),
    ["101", "103", "104", "108"]
  );

  const noArtistCg = await hitomiProvider.search("cat", 24, undefined, {
    excludeTypes: ["artistcg"],
  });
  assert.deepEqual(
    noArtistCg.map((r) => r.galleryId),
    ["101", "104", "108"]
  );
  assert.deepEqual(
    detailRequests(),
    [],
    "settings apply to remembered details"
  );
});

test("remembered gallery details expire after 6 hours", async (t) => {
  await hitomiProvider.search("cat", 3);
  const seen = detailRequests();
  assert.ok(seen.length > 0);
  const now = Date.now();

  t.mock.method(Date, "now", () => now + 6 * 60 * 60_000 - 60_000);
  fetchedUrls = [];
  await hitomiProvider.search("cat", 3);
  assert.deepEqual(
    detailRequests(),
    [],
    "still remembered just before 6 hours"
  );

  t.mock.method(Date, "now", () => now + 6 * 60 * 60_000);
  fetchedUrls = [];
  titleOverrides.set(101, "Renamed Upstream");
  const expired = await hitomiProvider.search("cat", 3);
  assert.deepEqual(detailRequests(), seen, "expired details are fetched again");
  assert.equal(expired[0].title, "Renamed Upstream");
});

test("a failed gallery detail request is retried by the next search", async () => {
  failingGalleries.add(104);
  const partial = await hitomiProvider.search("cat", 24);
  assert.deepEqual(
    partial.map((r) => r.galleryId),
    ["101", "103", "105", "107", "108"]
  );

  failingGalleries.clear();
  fetchedUrls = [];
  const recovered = await hitomiProvider.search("cat", 24);
  assert.deepEqual(
    recovered.map((r) => r.galleryId),
    ["101", "103", "104", "105", "107", "108"]
  );
  assert.deepEqual(detailRequests(), [104]);
});

test("looking up a gallery for download always fetches fresh details", async () => {
  const [searched] = await hitomiProvider.search("artist:sample_group cat", 1);
  assert.equal(searched.galleryId, "104");
  assert.equal(searched.title, "Cat Gallery 104");

  titleOverrides.set(104, "Revised Upstream");
  fetchedUrls = [];
  const gallery = await hitomiProvider.getGallery("104");
  assert.deepEqual(detailRequests(), [104]);
  assert.equal(gallery.title, "Revised Upstream");
  assert.deepEqual(gallery.pages, [
    `https://w1.gold-usergeneratedcontent.net/base//p//${"ab".repeat(32)}.webp`,
  ]);

  fetchedUrls = [];
  await hitomiProvider.getGallery("104");
  assert.deepEqual(detailRequests(), [104], "every download lookup is fresh");
});

test("the query for an artist's uncensored-marked galleries finds those marked by tag or only in the title", async () => {
  const query = hitomiDescriptor.uncensoredArtistQuery(
    "Lantern Keeper",
    "Korean"
  );
  const { items, total } = await hitomiProvider.searchPage!(query, 0, 100);

  // 504 carries no marking; 505 is the artist's Japanese edition.
  assert.equal(total, 3);
  assert.deepEqual(
    items.map(({ galleryId, title, tags, language }) => ({
      galleryId,
      title,
      tags,
      language,
    })),
    [
      {
        galleryId: "501",
        title: "The Lantern Keeper",
        tags: ["uncensored"],
        language: "korean",
      },
      {
        galleryId: "502",
        title: "Moth and Flame [Uncensored]",
        tags: [],
        language: "korean",
      },
      {
        galleryId: "503",
        title: "Paper Boats (decensored)",
        tags: [],
        language: "korean",
      },
    ]
  );
});

/** `count` ordinary tags, every other one from the female area. */
const ordinaryTags = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    tag: `tag ${index + 1}`,
    ...(index % 2 ? { female: "1" } : {}),
  }));

for (const edition of ["uncensored", "censored"])
  test(`a search result keeps the ${edition} tag of a gallery with more than 24 tags`, async () => {
    tagOverrides.set(104, [
      ...ordinaryTags(30),
      { tag: edition },
      { tag: "last tag" },
    ]);

    const [result] = await hitomiProvider.search("artist:sample_group cat", 1);

    assert.deepEqual(result.tags, [
      ...ordinaryTags(24).map(({ tag }) => tag),
      edition,
    ]);
    assert.equal(result.tagNamespaces?.length, 25);
    assert.deepEqual(result.tagNamespaces?.slice(22), [
      undefined,
      "female",
      undefined,
    ]);
  });

for (const edition of ["uncensored", "censored"])
  test(`gallery details keep the ${edition} tag of a gallery with more than 40 tags`, async () => {
    tagOverrides.set(104, [
      ...ordinaryTags(45),
      { tag: edition },
      { tag: "last tag" },
    ]);

    const gallery = await hitomiProvider.getGallery("104");

    assert.deepEqual(gallery.tags, [
      ...ordinaryTags(40).map(({ tag }) => tag),
      edition,
    ]);
    assert.equal(gallery.tagNamespaces?.length, 41);
    assert.deepEqual(gallery.tagNamespaces?.slice(38), [
      undefined,
      "female",
      undefined,
    ]);
  });

/** Replaces the tags of the artist's gallery 501 for one test. */
function tagLanternKeeper(t: TestContext, tags: string[]): void {
  const original = EDITION_GALLERIES[501].tags;
  EDITION_GALLERIES[501].tags = tags;
  t.after(() => (EDITION_GALLERIES[501].tags = original));
}

test("a Better Edition Search stores a gallery whose uncensored tag comes after the 24th", async (t) => {
  tagLanternKeeper(t, [
    ...ordinaryTags(30).map(({ tag }) => tag),
    "uncensored",
  ]);
  initDb();
  const library = mkdtempSync(path.join(tmpdir(), "htosho-hitomi-library-"));
  const seriesDir = path.join(library, "Sample Series");
  mkdirSync(seriesDir);
  writeFileSync(
    path.join(seriesDir, "lantern.cbz"),
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          "<ComicInfo><Title>The Lantern Keeper</Title><Artist>Lantern Keeper</Artist><LanguageISO>ko</LanguageISO></ComicInfo>"
        ),
      },
      { name: "001.jpg", data: Buffer.from("image") },
    ])
  );
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: mkdtempSync(path.join(tmpdir(), "htosho-hitomi-dl-")),
  });
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  invalidateDuplicateLibrary();
  const hitomiFetch = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = hitomiFetch;
    setKavitaConnection({ baseUrl: "", apiKey: "" });
  });
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        { id: 1, name: "Doujinshi", type: 0, folders: [library] },
      ]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json(scannedChapters(seriesDir));
    if (url.endsWith("/api/Series/42"))
      return Response.json({
        id: 42,
        libraryId: 1,
        name: "Sample Series",
        folderPath: seriesDir,
      });
    return hitomiFetch(input, init);
  };
  const { nhentai } = doujinProviders;
  t.after(() => (doujinProviders.nhentai = nhentai));
  doujinProviders.nhentai = {
    ...nhentai,
    searchPage: async () => ({ items: [], total: 0 }),
  };

  await runBetterEditionSearch({ scope: seriesScope(42), log: () => {} });

  assert.deepEqual(
    (await listBetterEditionFinds()).map((find) => find.galleryId),
    ["501"]
  );
});

test("an archive downloaded with its uncensored tag after the 40th is an uncensored Owned Copy", async (t) => {
  tagLanternKeeper(t, [
    ...ordinaryTags(45).map(({ tag }) => tag),
    "uncensored",
  ]);
  initDb();
  const downloadDirectory = mkdtempSync(
    path.join(tmpdir(), "htosho-hitomi-dl-")
  );
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory });
  invalidateDuplicateLibrary();
  const xml = generateComicInfoXml(await hitomiProvider.getGallery("501"));
  assert.match(xml, /<Tags><!\[CDATA\[tag 1, .*, tag 40, uncensored\]\]>/);
  writeFileSync(
    path.join(downloadDirectory, "lantern.cbz"),
    buildZip([
      { name: "ComicInfo.xml", data: Buffer.from(xml) },
      { name: "001.jpg", data: Buffer.from("image") },
    ])
  );

  const { reports } = await lookupLibraryMatches([
    {
      source: "nhentai",
      galleryId: "9",
      title: "The Lantern Keeper [Decensored]",
      artists: ["Lantern Keeper"],
      language: "korean",
      pageCount: 1,
    },
  ]);

  assert.equal(reports[0].matches.length, 1);
  assert.equal(
    reports[0].matches[0].betterEdition,
    undefined,
    "an uncensored copy is not improved on by another uncensored gallery"
  );
});

/** How many keyword id lists were read since the last reset. */
const dataReads = () =>
  fetchedUrls.filter((url) => url.endsWith(".data")).length;
/** The search a Better Edition Search sends for one artist. */
const askForUncensored = (artist: string) =>
  hitomiProvider.searchPage!(
    hitomiDescriptor.uncensoredArtistQuery(artist, "Korean"),
    0,
    100
  );

test("the uncensored and decensored keyword lists are read once for every artist asked about under one index version", async () => {
  const first = await askForUncensored("Lantern Keeper");
  assert.equal(dataReads(), 2, "one read per keyword");
  await askForUncensored("Evil");
  await askForUncensored("Sample Group");
  assert.equal(dataReads(), 2, "the other artists reuse both lists");
  // Once the search's own results are no longer remembered, it is run again
  // from the lists it was first run from, which nothing has changed.
  fetchedUrls = [];
  mock.method(Date, "now", () => realNow() + clockOffset + 6 * 60_000);
  const again = await askForUncensored("Lantern Keeper");
  assert.deepEqual(
    again.items.map((item) => item.galleryId),
    first.items.map((item) => item.galleryId)
  );
  assert.equal(dataReads(), 0);

  // A new index version has lists of its own.
  servedVersion = "v-test-2";
  try {
    mock.method(Date, "now", () => realNow() + clockOffset + 12 * 60_000);
    await askForUncensored("Lantern Keeper");
    assert.equal(dataReads(), 2);
    assert.ok(
      fetchedUrls.some((url) => url.endsWith("galleries.v-test-2.data"))
    );
  } finally {
    servedVersion = VERSION;
  }
});

test("a paged search that requires metadata fails when a result's details cannot be loaded, and one that does not returns the rest", async () => {
  const query = hitomiDescriptor.uncensoredArtistQuery(
    "Lantern Keeper",
    "Korean"
  );
  failingGalleries.add(502);

  await assert.rejects(
    hitomiProvider.searchPage!(query, 0, 100, undefined, {
      requireMetadata: true,
    })
  );

  const page = await hitomiProvider.searchPage!(query, 0, 100);
  assert.deepEqual(
    page.items.map((item) => item.galleryId),
    ["501", "503"]
  );
});

/** The first page of "many language:all" (image set 40_026 is never a result). */
const manyPage = (size: number) =>
  MANY_IDS.filter((id) => id !== 40_026).slice(0, size);

test("a slow gallery lookup does not hold back the rest of a page, and results keep the ranking order", async () => {
  const release = holdGalleryDetails((id) => id === 40_001);
  const page = hitomiProvider.searchPage!("many language:all", 0, 30);
  try {
    assert.equal(
      await untilDetailRequests(30),
      30,
      "every other lookup runs while the first is still loading"
    );
  } finally {
    release();
  }
  const { items } = await page;
  assert.deepEqual(
    items.map((item) => Number(item.galleryId)),
    manyPage(30)
  );
});

test("search stops looking up galleries once it has enough results", async () => {
  const results = await hitomiProvider.search("many language:all", 5);
  assert.deepEqual(
    results.map((item) => Number(item.galleryId)),
    manyPage(5)
  );
  assert.ok(
    detailRequests().length < 20,
    `stopped before the scan limit, after ${detailRequests().length} lookups`
  );
});

test("image routing starts loading as soon as hydration starts", async () => {
  const release = holdGalleryDetails();
  const page = hitomiProvider.searchPage!("cat", 0, 3);
  try {
    await untilDetailRequests(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(
      fetchedUrls.some((url) => url.endsWith("/gg.js")),
      "gg.js is requested before any gallery details arrive"
    );
  } finally {
    release();
  }
  const { items } = await page;
  assert.deepEqual(
    items.map((item) => Number(item.galleryId)),
    [101, 103, 104]
  );
  assert.equal(fetchedUrls.filter((url) => url.endsWith("/gg.js")).length, 1);
});

test("aborting a search page stops it from starting more gallery lookups", async () => {
  const release = holdGalleryDetails();
  const controller = new AbortController();
  const page = hitomiProvider.searchPage!(
    "many language:all",
    0,
    50,
    undefined,
    {
      signal: controller.signal,
    }
  );
  let started: number;
  try {
    started = await untilDetailRequests(12);
    assert.ok(started > 0 && started < 50);
    controller.abort();
    await assert.rejects(page);
  } finally {
    release();
  }
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(detailRequests().length, started);
});

test("a search page read that fails after its request was given up is read again by the next search", async () => {
  let fail!: () => void;
  keywordListFailure = new Promise<void>((resolve) => (fail = resolve));
  const controller = new AbortController();
  const givenUp = hitomiProvider.searchPage!("cat", 0, 3, undefined, {
    signal: controller.signal,
  });
  // The keyword list is being read when the request is given up; the read
  // goes on without it, and then fails.
  const deadline = realNow() + 1_000;
  while (
    !fetchedUrls.some((url) => url.endsWith(".data")) &&
    realNow() < deadline
  )
    await new Promise((resolve) => setTimeout(resolve, 5));
  controller.abort();
  await assert.rejects(givenUp);
  fail();
  await new Promise((resolve) => setTimeout(resolve, 20));
  keywordListFailure = null;

  const page = await hitomiProvider.searchPage!("cat", 0, 3);
  assert.deepEqual(
    page.items.map((item) => Number(item.galleryId)),
    [101, 103, 104]
  );
});

for (const { name, status } of [
  { name: "answers with an error", status: 503 },
  { name: "does not answer", status: 0 },
]) {
  test(`a search fails, instead of finding nothing, when a list it reads ${name}`, async () => {
    // The list the search ranks by.
    failingIndexes.set("/n/artist/sample group-english.nozomi", status);
    await assert.rejects(hitomiProvider.search("artist:sample_group", 10));
    await assert.rejects(
      hitomiProvider.searchPage!("artist:sample_group", 0, 10)
    );
    failingIndexes.clear();
    const page = await hitomiProvider.searchPage!("artist:sample_group", 0, 10);
    assert.deepEqual(
      page.items.map((item) => Number(item.galleryId)),
      [104, 101, 108]
    );

    // A list it narrows by, and one it leaves out.
    failingIndexes.set("/n/index-english.nozomi", status);
    await assert.rejects(hitomiProvider.search("cat", 10));
    failingIndexes.clear();
    failingIndexes.set("/n/artist/evil-all.nozomi", status);
    await assert.rejects(hitomiProvider.search("cat -artist:evil", 10));
    await assert.rejects(hitomiProvider.search("cat artist:evil or moon", 10));
  });
}

test("a list the site does not have still matches nothing", async () => {
  assert.deepEqual(await hitomiProvider.search("artist:nobody", 10), []);
  assert.deepEqual(await hitomiProvider.search("cat -artist:nobody", 3), [
    ...(await hitomiProvider.search("cat", 3)),
  ]);
});

test("a tag lookup that fails is not remembered as a tag the site does not have", async () => {
  tagIndexAnswer = () => new Response(null, { status: 503 });
  await assert.rejects(hitomiProvider.resolveTagInfo!("stockings"));
  tagIndexAnswer = () => {
    throw new TypeError("fetch failed");
  };
  await assert.rejects(hitomiProvider.resolveTagInfo!("stockings"));

  tagIndexAnswer = () =>
    new Response(
      JSON.stringify([
        ["stockings", 7, "male"],
        ["stockings", 90, "female"],
      ])
    );
  assert.deepEqual(await hitomiProvider.resolveTagInfo!("stockings"), {
    name: "stockings",
    ns: "female",
    count: 90,
  });

  // A name the site has no tag for is an answer, and is remembered.
  tagIndexAnswer = () => new Response(null, { status: 404 });
  assert.equal(await hitomiProvider.resolveTagInfo!("no such tag"), null);
  fetchedUrls = [];
  assert.equal(await hitomiProvider.resolveTagInfo!("no such tag"), null);
  assert.equal(fetchedUrls.length, 0);
});
