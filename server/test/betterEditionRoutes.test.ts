/**
 * The Better editions routes: listing the stored finds a Better Edition Search
 * left behind, dismissing and restoring them, and starting a search for one
 * series. Also the daily maintenance of those finds, observed through the list.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  after,
  afterEach,
  beforeEach,
  test,
  type TestContext,
} from "node:test";
import Database from "better-sqlite3";
import { and, eq } from "drizzle-orm";
import type { DoujinSource } from "../src/contracts/doujin.js";
import type { DoujinSearchResult } from "../src/downloader/types.js";
import { readJson } from "./helpers/json.js";
import { scannedChapters } from "./helpers/kavita.js";
import { until } from "./helpers/waiting.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-routes-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const {
  betterEditionFindsCache,
  listBetterEditionFinds,
  pruneBetterEditionSearch,
  runBetterEditionSearch,
  seriesScope,
} = await import("../src/services/betterEditionSearch.js");
const { invalidateDuplicateLibrary, rememberDuplicateLibraryRoots } =
  await import("../src/services/galleryDuplicates.js");
const { setDownloaderSettings, setKavitaConnection, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { api } = await import("../src/routes/api.js");
initDb();

const defaultCacheTtl = betterEditionFindsCache.ttlMs;
const SERIES_ID = 42;
const HITOMI_COVER =
  "https://a1.gold-usergeneratedcontent.net/webpbigtn/1/23/abc.webp";
const NHENTAI_COVER = "https://t3.nhentai.net/galleries/987654/cover.jpg";
/** The public form of a proxied cover, written out independently. */
const proxied = (url: string) =>
  `/media?u=${Buffer.from(url, "utf8").toString("base64url")}`;

const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
let seriesDir = "";
/** What each stand-in Doujin Provider answers every query with. */
let answers: Partial<Record<DoujinSource, DoujinSearchResult[]>>;

/** A real archive of the searched series, with ComicInfo metadata. */
function archive(name: string, title: string, artist = "Sample Artist") {
  const file = path.join(seriesDir, name);
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          `<ComicInfo><Title>${title}</Title><Artist>${artist}</Artist><LanguageISO>en</LanguageISO></ComicInfo>`
        ),
      },
      ...Array.from({ length: 20 }, (_, index) => ({
        name: `${String(index + 1).padStart(3, "0")}.jpg`,
        data: Buffer.from("image"),
      })),
    ])
  );
  return file;
}

/** A search result as a Doujin Provider's paged search returns it. */
function gallery(
  source: DoujinSource,
  galleryId: string,
  title: string,
  patch: Partial<DoujinSearchResult> = {}
): DoujinSearchResult {
  return {
    source,
    galleryId,
    title,
    artists: ["Sample Artist"],
    language: "english",
    pageCount: 20,
    tags: [],
    coverUrl: `https://covers.example/${source}/${galleryId}.jpg`,
    url: `https://${source}.example/g/${galleryId}`,
    ...patch,
  };
}

/** Run a Better Edition Search for the series, as its Task would. */
const search = () =>
  runBetterEditionSearch({ scope: seriesScope(SERIES_ID), log: () => {} });

const list = (query = "", tag?: string) =>
  api.request(`/doujin/better-editions${query}`, {
    headers: tag ? { "If-None-Match": tag } : {},
  });

interface ListedFind {
  source: string;
  galleryId: string;
  coverUrl: string | null;
  foundAt: string;
  ownedCopies: { source: string; galleryId: string; path?: string }[];
}
/** A page of the list, as the route replied. */
async function listed(
  query = ""
): Promise<{ items: ListedFind[]; total: number }> {
  const response = await list(query);
  assert.equal(response.status, 200, query);
  return readJson(response);
}
const inOrder = (values: string[]) =>
  values.toSorted((a, b) => (a < b ? -1 : a > b ? 1 : 0));
/** The gallery IDs of a page of the list, in a fixed order. */
const listedIds = async (query = "") =>
  inOrder((await listed(query)).items.map((item) => item.galleryId));
/** The archives of the Owned Copies a listed find improves on, in a fixed order. */
const copiesOf = async (galleryId: string) =>
  inOrder(
    (await listed()).items
      .find((item) => item.galleryId === galleryId)
      ?.ownedCopies.map((copy) => copy.path ?? "") ?? []
  );

/** The Owned Copies a listed find improves on, as `<source>:<galleryId>`. */
const copyKeys = (find: ListedFind) =>
  find.ownedCopies.map((owned) => `${owned.source}:${owned.galleryId}`);

const start = (body: unknown = { seriesId: SERIES_ID }) =>
  api.request("/doujin/better-editions/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const searchStatus = async () =>
  readJson(await api.request("/doujin/better-editions/search"));

beforeEach(() => {
  for (const table of [
    schema.downloadQueue,
    schema.ownedGalleries,
    schema.galleryTags,
    schema.keyValueStore,
    schema.betterEditionFinds,
    schema.jobs,
    schema.jobLogs,
  ])
    getDb().delete(table).run();
  // Reopening drops in-memory duplicate state, as a restart would.
  closeDb();
  const libraryRoot = fs.mkdtempSync(path.join(dataDir, "library-"));
  seriesDir = path.join(libraryRoot, "Sample Series");
  fs.mkdirSync(seriesDir);
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: fs.mkdtempSync(path.join(dataDir, "downloads-")),
  });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        { id: 1, name: "Doujinshi", type: 0, folders: [libraryRoot] },
      ]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json(scannedChapters(seriesDir));
    if (url.endsWith(`/api/Series/${SERIES_ID}`))
      return Response.json({
        id: SERIES_ID,
        libraryId: 1,
        name: "Sample Series",
        folderPath: seriesDir,
      });
    throw new Error(`Unexpected network request: ${url}`);
  };
  answers = {};
  for (const source of ["hitomi", "nhentai", "ehentai"] as const)
    doujinProviders[source] = {
      ...originalProviders[source],
      // No images to compare: these tests are about the queries.
      getSmallPages: undefined,
      async getGallery() {
        throw new Error("A Better Edition Search fetches no gallery page");
      },
      async search() {
        throw new Error("A Better Edition Search uses the paged search");
      },
      async searchPage(_query, offset, limit) {
        const all = answers[source] ?? [];
        return { items: all.slice(offset, offset + limit), total: all.length };
      },
    };
  invalidateDuplicateLibrary();
  // A change made behind H-Tosho's back (an archive deleted, a row written
  // directly) shows once the brief cache of the lists lapses. Most tests read
  // as if it had; those about the cache keep lists as the server does.
  betterEditionFindsCache.ttlMs = 0;
});
afterEach(() => {
  Object.assign(doujinProviders, originalProviders);
  globalThis.fetch = originalFetch;
});
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("the list returns each find with the Owned Copy it improves on and a public cover, while stored finds keep the raw one", async () => {
  const lantern = archive("lantern.cbz", "The Lantern Keeper");
  const harbour = archive("harbour.cbz", "Harbour Lights");
  answers.hitomi = [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]", {
      coverUrl: HITOMI_COVER,
    }),
  ];
  answers.nhentai = [
    gallery("nhentai", "601", "Harbour Lights [Uncensored]", {
      coverUrl: NHENTAI_COVER,
    }),
  ];
  await search();

  const page = await listed();

  assert.equal(page.total, 2);
  const byKey = new Map(
    page.items.map((item) => [`${item.source}:${item.galleryId}`, item])
  );
  const { foundAt, ...hitomiFind } = byKey.get("hitomi:501")!;
  assert.deepEqual(hitomiFind, {
    source: "hitomi",
    galleryId: "501",
    title: "The Lantern Keeper [Decensored]",
    artists: ["Sample Artist"],
    language: "english",
    pageCount: 20,
    coverUrl: proxied(HITOMI_COVER),
    url: "https://hitomi.example/g/501",
    ownedCopies: [
      {
        title: "The Lantern Keeper",
        source: "library",
        galleryId: lantern,
        path: lantern,
        match: "title",
        pageCount: 20,
      },
    ],
  });
  assert.ok(!Number.isNaN(Date.parse(foundAt)));
  // nHentai covers load directly, so they are left as they are.
  assert.equal(byKey.get("nhentai:601")!.coverUrl, NHENTAI_COVER);
  assert.deepEqual(byKey.get("nhentai:601")!.ownedCopies, [
    {
      title: "Harbour Lights",
      source: "library",
      galleryId: harbour,
      path: harbour,
      match: "title",
      pageCount: 20,
    },
  ]);
  // What the module keeps is raw: only the route's reply is made public.
  assert.deepEqual(
    new Set((await listBetterEditionFinds()).map((find) => find.coverUrl)),
    new Set([HITOMI_COVER, NHENTAI_COVER])
  );
});

test("the list pages its finds and refuses a page it cannot serve", async () => {
  const titles = [
    "Work One",
    "Work Two",
    "Work Three",
    "Work Four",
    "Work Five",
  ];
  titles.forEach((title, index) => archive(`${index}.cbz`, title));
  answers.hitomi = titles.map((title, index) =>
    gallery("hitomi", String(700 + index), `${title} [Uncensored]`)
  );
  await search();

  const first = await listedIds("?limit=2");
  const second = await listedIds("?offset=2&limit=2");
  const last = await listedIds("?offset=4&limit=2");
  assert.deepEqual(
    [first.length, second.length, last.length],
    [2, 2, 1],
    "each page holds what was asked for, and the last one what is left"
  );
  assert.deepEqual(
    inOrder([...first, ...second, ...last]),
    ["700", "701", "702", "703", "704"],
    "the pages together hold every find once"
  );
  assert.deepEqual(await listedIds("?offset=5&limit=2"), []);
  assert.equal((await listedIds()).length, 5);
  // Every page says how many finds there are in all.
  assert.deepEqual(
    [(await listed("?limit=2")).total, (await listed("?offset=5")).total],
    [5, 5]
  );

  for (const query of [
    "?offset=-1",
    "?offset=1.5",
    "?offset=abc",
    "?limit=0",
    "?limit=101",
    "?limit=abc",
  ]) {
    const response = await list(query);
    assert.equal(response.status, 400, query);
    assert.deepEqual(await readJson(response), {
      error: "Invalid page of finds.",
    });
  }
});

test("a find leaves the list once its gallery is downloaded or owned", async () => {
  const titles = ["Work One", "Work Two", "Work Three", "Work Four"];
  titles.forEach((title, index) => archive(`${index}.cbz`, title));
  answers.hitomi = titles.map((title, index) =>
    gallery("hitomi", String(800 + index), `${title} [Uncensored]`)
  );
  await search();
  assert.deepEqual(await listedIds(), ["800", "801", "802", "803"]);

  // 800 finished downloading, 801 is still in the download queue.
  getDb()
    .insert(schema.downloadQueue)
    .values([
      { source: "hitomi", galleryId: "800", status: "completed" },
      { source: "hitomi", galleryId: "801", status: "queued" },
    ])
    .run();
  // 802 is owned: what a completed download records, kept when its history is cleared.
  const { recordGalleryTags } =
    await import("../src/services/recommendations.js");
  recordGalleryTags("hitomi", {
    source: "hitomi",
    galleryId: "802",
    title: "Work Three [Uncensored]",
    artists: ["Sample Artist"],
    tags: ["uncensored"],
    pages: [],
  });

  assert.deepEqual(await listedIds(), ["801", "803"]);
  assert.equal((await listed()).total, 2);
});

test("a find leaves the list once none of the Owned Copies it improves on exist any more", async () => {
  const first = archive("lantern.cbz", "The Lantern Keeper");
  const second = archive("lantern (scan 2).cbz", "The Lantern Keeper");
  const harbour = archive("harbour.cbz", "Harbour Lights");
  answers.hitomi = [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
    gallery("hitomi", "502", "Harbour Lights [Uncensored]"),
  ];
  await search();
  assert.deepEqual(await copiesOf("501"), inOrder([first, second]));

  // One of two copies is deleted: the find stays, for the copy that is left.
  fs.rmSync(first);
  assert.deepEqual(await copiesOf("501"), [second]);
  assert.deepEqual(await copiesOf("502"), [harbour]);

  fs.rmSync(second);
  assert.deepEqual(await listedIds(), ["502"]);
  assert.equal((await listed()).total, 1);
});

/** Record a gallery H-Tosho downloaded earlier: an Owned Copy with no archive in the library. */
async function downloadedEarlier(galleryId: string, title: string) {
  const { recordGalleryTags } =
    await import("../src/services/recommendations.js");
  recordGalleryTags("nhentai", {
    source: "nhentai",
    galleryId,
    title,
    artists: ["Sample Artist"],
    language: "english",
    tags: [],
    pages: [],
  });
}

test("an Owned Copy with no archive is named on a listed find, and does not keep the find listed or counted once its archives are gone", async () => {
  const copy = archive("harbour.cbz", "Quiet Harbour");
  await downloadedEarlier("900", "Quiet Harbour");
  answers.hitomi = [gallery("hitomi", "901", "Quiet Harbour [Uncensored]")];
  await search();
  assert.deepEqual(copyKeys((await listed()).items[0]), [
    `library:${copy}`,
    "nhentai:900",
  ]);
  assert.deepEqual(await waitingCount(), { count: 1 });

  fs.rmSync(copy);

  assert.deepEqual(await listed(), { items: [], total: 0 });
  assert.deepEqual(await waitingCount(), { count: 0 });
});

test("the daily maintenance deletes a find whose only Owned Copy left has no archive", async () => {
  // Another archive keeps the series folder in use, so the deletion is one.
  archive("meadow.cbz", "Meadow Song");
  const copy = archive("harbour.cbz", "Quiet Harbour");
  await downloadedEarlier("900", "Quiet Harbour");
  answers.hitomi = [gallery("hitomi", "901", "Quiet Harbour [Uncensored]")];
  await search();
  fs.rmSync(copy);

  await pruneBetterEditionSearch();

  // The find does not come back with the archive: its row is gone.
  archive("harbour.cbz", "Quiet Harbour");
  assert.deepEqual(await listedIds(), []);
});

/** Dismiss or restore finds through their routes. */
const act = (action: "dismiss" | "restore", body: unknown) =>
  api.request(`/doujin/better-editions/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const hitomiFinds = (...galleryIds: string[]) => ({
  items: galleryIds.map((galleryId) => ({ source: "hitomi", galleryId })),
});
/** Three works in the series, each with a stored find: 700, 701 and 702. */
async function threeFinds() {
  const titles = ["Work One", "Work Two", "Work Three"];
  const archives = titles.map((title, index) => archive(`${index}.cbz`, title));
  answers.hitomi = titles.map((title, index) =>
    gallery("hitomi", String(700 + index), `${title} [Uncensored]`, {
      coverUrl: HITOMI_COVER,
    })
  );
  await search();
  return archives;
}

test("dismissing finds moves them from the waiting filter to the dismissed one, and restoring moves them back", async () => {
  await threeFinds();
  assert.deepEqual(await listedIds("?view=waiting"), ["700", "701", "702"]);
  assert.deepEqual(await listedIds("?view=dismissed"), []);

  const dismissed = await act("dismiss", hitomiFinds("700", "702"));

  assert.equal(dismissed.status, 200);
  assert.deepEqual(await readJson(dismissed), { ok: true });
  assert.deepEqual(await listedIds("?view=waiting"), ["701"]);
  assert.deepEqual(await listedIds("?view=dismissed"), ["700", "702"]);
  // With no filter named, the list is the waiting one.
  assert.deepEqual(await listedIds(), ["701"]);
  assert.equal((await listed()).total, 1);

  const restored = await act("restore", hitomiFinds("700"));

  assert.equal(restored.status, 200);
  assert.deepEqual(await readJson(restored), { ok: true });
  assert.deepEqual(await listedIds("?view=waiting"), ["700", "701"]);
  assert.deepEqual(await listedIds("?view=dismissed"), ["702"]);
});

test("the dismissed filter pages its finds with public covers, and leaves out a find that was downloaded or whose Owned Copy is gone", async () => {
  const [, second] = await threeFinds();
  await act("dismiss", hitomiFinds("700", "701", "702"));

  const page = await listed("?view=dismissed&limit=2");
  assert.equal(page.items.length, 2);
  assert.equal(page.total, 3);
  assert.deepEqual(
    page.items.map((item) => item.coverUrl),
    [proxied(HITOMI_COVER), proxied(HITOMI_COVER)]
  );
  assert.equal((await listedIds("?view=dismissed&offset=2&limit=2")).length, 1);

  // 700 was downloaded after all, and the copy 701 improves on was deleted.
  getDb()
    .insert(schema.downloadQueue)
    .values({ source: "hitomi", galleryId: "700", status: "completed" })
    .run();
  fs.rmSync(second);

  assert.deepEqual(await listedIds("?view=dismissed"), ["702"]);
  assert.equal((await listed("?view=dismissed")).total, 1);
  assert.deepEqual(await listedIds("?view=waiting"), []);
});

test("a search that finds a dismissed find again leaves it under the dismissed filter", async () => {
  await threeFinds();
  await act("dismiss", hitomiFinds("701"));

  await search();

  assert.deepEqual(await listedIds("?view=waiting"), ["700", "702"]);
  assert.deepEqual(await listedIds("?view=dismissed"), ["701"]);
});

test("the list refuses a filter it does not have", async () => {
  await threeFinds();

  for (const query of ["?view=all", "?view=", "?view=Dismissed"]) {
    const response = await list(query);
    assert.equal(response.status, 400, query);
    assert.deepEqual(await readJson(response), {
      error: "Unknown list of finds. Ask for waiting or dismissed.",
    });
  }
});

test("dismissing and restoring refuse a request that names its finds wrongly, and change nothing", async () => {
  await threeFinds();
  await act("dismiss", hitomiFinds("702"));
  const tooMany = hitomiFinds(
    ...Array.from({ length: 101 }, (_, index) => String(700 + index))
  );

  for (const action of ["dismiss", "restore"] as const) {
    for (const body of [
      {},
      { items: [] },
      { items: "700" },
      { items: [{ source: "hitomi" }] },
      { items: [{ source: "hitomi", galleryId: 700 }] },
      { items: [{ source: "hitomi", galleryId: " " }] },
      { items: [{ source: "elsewhere", galleryId: "700" }] },
      // One wrong item refuses the whole request.
      { items: [...hitomiFinds("700", "702").items, { source: "hitomi" }] },
      { ...hitomiFinds("700", "702"), dismissed: true },
      tooMany,
      [hitomiFinds("700")],
    ]) {
      const response = await act(action, body);
      assert.equal(response.status, 400, `${action} ${JSON.stringify(body)}`);
      assert.deepEqual(await readJson(response), {
        error:
          "Provide 1–100 finds, each with its Doujin Provider and gallery ID.",
      });
    }
    const unreadable = await api.request(`/doujin/better-editions/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{",
    });
    assert.equal(unreadable.status, 400, action);
  }

  assert.deepEqual(await listedIds("?view=waiting"), ["700", "701"]);
  assert.deepEqual(await listedIds("?view=dismissed"), ["702"]);
});

test("dismissing or restoring galleries that are not stored finds is answered as not found", async () => {
  await threeFinds();

  for (const action of ["dismiss", "restore"] as const) {
    const response = await act(action, {
      items: [
        { source: "hitomi", galleryId: "999" },
        // The same gallery ID on another Doujin Provider is another gallery.
        { source: "nhentai", galleryId: "700" },
      ],
    });
    assert.equal(response.status, 404, action);
    assert.deepEqual(await readJson(response), {
      error: "Find not found. Refresh the list and try again.",
    });
  }
  assert.deepEqual(await listedIds("?view=waiting"), ["700", "701", "702"]);

  // A request that names a stored find among unknown ones acts on the stored one.
  const mixed = await act("dismiss", hitomiFinds("700", "999"));
  assert.equal(mixed.status, 200);
  assert.deepEqual(await listedIds("?view=dismissed"), ["700"]);
  // Dismissing a dismissed find, or restoring a waiting one, is not an error.
  assert.equal((await act("dismiss", hitomiFinds("700"))).status, 200);
  assert.equal((await act("restore", hitomiFinds("701"))).status, 200);
  assert.deepEqual(await listedIds("?view=waiting"), ["701", "702"]);
  assert.deepEqual(await listedIds("?view=dismissed"), ["700"]);
});

/** How many finds are waiting, as the count route replied. */
async function waitingCount(): Promise<unknown> {
  const response = await api.request("/doujin/better-editions/count");
  assert.equal(response.status, 200);
  return readJson(response);
}

test("the count is how many finds are waiting, and zero while there are none", async () => {
  assert.deepEqual(await waitingCount(), { count: 0 });

  await threeFinds();

  assert.deepEqual(await waitingCount(), { count: 3 });
});

/** The total the waiting list reports, read from a page smaller than the list. */
const waitingTotal = async () => (await listed("?view=waiting&limit=1")).total;

test("dismissing a find lowers the count and restoring it raises it again", async () => {
  await threeFinds();

  await act("dismiss", hitomiFinds("700", "702"));

  assert.deepEqual(await waitingCount(), { count: 1 });
  assert.equal(await waitingTotal(), 1);

  await act("restore", hitomiFinds("700"));

  assert.deepEqual(await waitingCount(), { count: 2 });
  assert.equal(await waitingTotal(), 2);
});

test("the count leaves out what the waiting list leaves out: a downloaded or owned gallery, and a find whose Owned Copies are gone", async () => {
  const titles = ["Work One", "Work Two", "Work Three", "Work Four"];
  const archives = titles.map((title, index) => archive(`${index}.cbz`, title));
  answers.hitomi = titles.map((title, index) =>
    gallery("hitomi", String(800 + index), `${title} [Uncensored]`)
  );
  await search();
  assert.deepEqual(await waitingCount(), { count: 4 });

  // 800 is still downloading: it keeps waiting until its download completes.
  getDb()
    .insert(schema.downloadQueue)
    .values({ source: "hitomi", galleryId: "800", status: "downloading" })
    .run();
  assert.deepEqual(await waitingCount(), { count: 4 });
  getDb()
    .update(schema.downloadQueue)
    .set({ status: "completed" })
    .where(eq(schema.downloadQueue.galleryId, "800"))
    .run();
  assert.deepEqual(await waitingCount(), { count: 3 });

  // 801 is owned, and the only copy 802 improves on was deleted.
  const { recordGalleryTags } =
    await import("../src/services/recommendations.js");
  recordGalleryTags("hitomi", {
    source: "hitomi",
    galleryId: "801",
    title: "Work Two [Uncensored]",
    artists: ["Sample Artist"],
    tags: ["uncensored"],
    pages: [],
  });
  fs.rmSync(archives[2]);

  assert.deepEqual(await waitingCount(), { count: 1 });
  assert.equal(await waitingTotal(), 1);
  assert.deepEqual(await listedIds("?view=waiting"), ["803"]);
});

test("starting a search for a series queues its Task and returns the Task reference", async () => {
  const response = await start();

  assert.equal(response.status, 202);
  const { id, ...rest } = await readJson(response);
  assert.deepEqual(rest, {});
  const { job } = await readJson(await api.request(`/jobs/${id}`));
  assert.equal(job.type, "find-better-editions");
  assert.equal(job.status, "queued");
  assert.equal(job.payload.seriesId, SERIES_ID);
  // The Tasks page names the series the search is for.
  assert.deepEqual(job.context.series, [
    { id: SERIES_ID, name: "Sample Series" },
  ]);
});

test("a second search is refused with the Task's plain reason while one is queued or running", async () => {
  const first = await readJson(await start());

  const second = await start();

  assert.equal(second.status, 409);
  assert.deepEqual(await readJson(second), {
    error:
      "A Better Edition Search is already queued or running. Start another once it has settled, or cancel it first.",
  });
  // Once the first has settled, another may start.
  await api.request(`/jobs/${first.id}/cancel`, { method: "POST" });
  assert.equal((await start()).status, 202);
});

test("a search is not started for a malformed command or without Kavita", async () => {
  for (const body of [{}, { seriesId: 0 }, { seriesId: "42" }, [SERIES_ID]]) {
    const response = await start(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(typeof (await readJson(response)).error, "string");
  }
  const unreadable = await api.request("/doujin/better-editions/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{",
  });
  assert.equal(unreadable.status, 400);

  setKavitaConnection({ baseUrl: "", apiKey: "" });
  const unconnected = await start();
  assert.equal(unconnected.status, 503);
  assert.deepEqual(await readJson(unconnected), {
    error: "Connect Kavita before searching for better editions.",
  });

  assert.deepEqual(await readJson(await api.request("/jobs")), []);
});

test("the search status is the queued or running search, else the latest one, else nothing", async () => {
  // Another kind of Task is not a Better Edition Search.
  getDb().insert(schema.jobs).values({ type: "scan-matchable" }).run();
  assert.equal(await searchStatus(), null);

  const first = await readJson(await start());
  const queued = await searchStatus();
  assert.deepEqual(
    [queued.id, queued.type, queued.status],
    [first.id, "find-better-editions", "queued"]
  );

  await api.request(`/jobs/${first.id}/cancel`, { method: "POST" });
  const settled = await searchStatus();
  assert.deepEqual([settled.id, settled.status], [first.id, "cancelled"]);

  const second = await readJson(await start());
  assert.equal((await searchStatus()).id, second.id);
});

test("the daily maintenance deletes finds that can never be listed again, and no others", async () => {
  // Another series keeps the library folder in use while this one changes.
  fs.mkdirSync(path.join(seriesDir, "..", "Other Series"));
  archive(path.join("..", "Other Series", "other.cbz"), "Another Work");
  const lantern = archive("lantern.cbz", "The Lantern Keeper");
  archive("harbour.cbz", "Harbour Lights");
  archive("meadow.cbz", "Meadow Song");
  answers.hitomi = [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
    gallery("hitomi", "502", "Harbour Lights [Uncensored]"),
    gallery("hitomi", "503", "Meadow Song [Uncensored]"),
  ];
  await search();
  assert.deepEqual(await listedIds(), ["501", "502", "503"]);
  const download = getDb()
    .insert(schema.downloadQueue)
    .values({ source: "hitomi", galleryId: "502", status: "completed" })
    .returning({ id: schema.downloadQueue.id })
    .get();
  fs.rmSync(lantern);
  assert.deepEqual(await listedIds(), ["503"]);

  await pruneBetterEditionSearch();

  // Neither comes back when what hid it is undone: their rows are gone.
  archive("lantern.cbz", "The Lantern Keeper");
  getDb()
    .delete(schema.downloadQueue)
    .where(eq(schema.downloadQueue.id, download.id))
    .run();
  assert.deepEqual(await listedIds(), ["503"]);
  // A later search stores them again.
  await search();
  assert.deepEqual(await listedIds(), ["501", "502", "503"]);
});

test("the daily maintenance keeps a find whose library folder is not there at the moment", async () => {
  const lantern = archive("lantern.cbz", "The Lantern Keeper");
  answers.hitomi = [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];
  await search();
  // The library's folder is empty, as an unmounted share's mount point is.
  fs.rmSync(seriesDir, { recursive: true });
  assert.deepEqual(await listedIds(), []);

  await pruneBetterEditionSearch();

  fs.mkdirSync(seriesDir);
  fs.renameSync(archive("restored.cbz", "The Lantern Keeper"), lantern);
  assert.deepEqual(await listedIds(), ["501"]);
});

/** Set what the download queue holds for a gallery: one download with this status, or none. */
function setDownload(
  source: DoujinSource,
  galleryId: string,
  status: "queued" | "completed" | null
) {
  const { downloadQueue: queue } = schema;
  getDb()
    .delete(queue)
    .where(and(eq(queue.source, source), eq(queue.galleryId, galleryId)))
    .run();
  if (status) getDb().insert(queue).values({ source, galleryId, status }).run();
}

test("the daily maintenance keeps a downloaded find while another find names its archive, and deletes it once none does", async () => {
  archive("lantern.cbz", "The Lantern Keeper | Glass Harbour");
  archive("meadow.cbz", "Meadow Song");
  answers.hitomi = [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
    gallery("hitomi", "503", "Meadow Song [Uncensored]"),
  ];
  answers.nhentai = [gallery("nhentai", "901", "Glass Harbour [Uncensored]")];
  await search();
  setDownload("hitomi", "501", "completed");
  setDownload("hitomi", "503", "queued");
  assert.deepEqual(await listedIds(), ["503"]);

  await pruneBetterEditionSearch();

  // The other find still stays hidden.
  assert.deepEqual(await listedIds(), ["503"]);
  assert.deepEqual(await waitingCount(), { count: 1 });
  // Both come back with the download undone: no row is gone.
  setDownload("hitomi", "501", null);
  assert.deepEqual(await listedIds(), ["501", "503", "901"]);

  setDownload("hitomi", "501", "completed");
  setDownload("nhentai", "901", "completed");
  await pruneBetterEditionSearch();

  // With both downloaded nothing is left to hide, so neither row was kept.
  setDownload("hitomi", "501", null);
  setDownload("nhentai", "901", null);
  assert.deepEqual(await listedIds(), ["503"]);
});

/*
 * The lists are cached briefly, per Kavita server, for Home's count and every
 * page of both views; what H-Tosho itself changes shows at once.
 */

/** Keep computed lists for as long as the server does. */
const cacheAsTheServerDoes = () => {
  betterEditionFindsCache.ttlMs = defaultCacheTtl;
};

/**
 * Watch the archive lookups on disk: how many there were, how many were in
 * flight at once, and, once `hold()` is called, keep each one waiting until
 * `release()`, as a slow network share would.
 */
function watchArchiveLookups(t: TestContext) {
  const access = fs.promises.access.bind(fs.promises);
  let held = false;
  const released = Promise.withResolvers<void>();
  const watch = {
    calls: 0,
    inFlight: 0,
    most: 0,
    hold: () => (held = true),
    release: () => {
      held = false;
      released.resolve();
    },
    /** Synchronous lookups, which block every other request while the disk answers. */
    blocking: t.mock.method(fs, "existsSync"),
  };
  t.mock.method(
    fs.promises,
    "access",
    async (...args: Parameters<typeof access>) => {
      watch.calls++;
      watch.most = Math.max(watch.most, ++watch.inFlight);
      try {
        if (held) await released.promise;
        return await access(...args);
      } finally {
        watch.inFlight--;
      }
    }
  );
  return watch;
}

/** Twenty works in the series, each with a stored find: 600 to 619. */
async function twentyFinds() {
  const titles = Array.from({ length: 20 }, (_, index) => `Work ${index + 1}`);
  titles.forEach((title, index) => archive(`${index}.cbz`, title));
  answers.hitomi = titles.map((title, index) =>
    gallery("hitomi", String(600 + index), `${title} [Uncensored]`)
  );
  await search();
}

test("listing and counting look up at most 16 archives at a time, never blocking, and other requests are answered meanwhile", async (t) => {
  await twentyFinds();
  cacheAsTheServerDoes();
  const lookups = watchArchiveLookups(t);
  lookups.hold();

  const page = listed("?limit=5");
  const count = waitingCount();
  await until(() => lookups.inFlight === 16, "16 archive lookups in flight");

  // The share has not answered, yet an unrelated request is.
  const status = await api.request("/doujin/better-editions/search");
  assert.equal(status.status, 200);

  lookups.release();
  assert.equal((await page).total, 20);
  assert.deepEqual(await count, { count: 20 });
  assert.equal(lookups.most, 16);
  assert.equal(lookups.blocking.mock.callCount(), 0);
});

test("a search looks up archives without blocking, and other requests are answered while the share is slow", async (t) => {
  archive("lantern.cbz", "The Lantern Keeper");
  answers.hitomi = [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
  ];
  const lookups = watchArchiveLookups(t);
  lookups.hold();

  const searching = search();
  await until(() => lookups.inFlight > 0, "an archive lookup in flight");

  // The share has not answered, yet an unrelated request is.
  const status = await api.request("/doujin/better-editions/search");
  assert.equal(status.status, 200);

  lookups.release();
  assert.equal((await searching).newFinds, 1);
  assert.deepEqual(await listedIds(), ["501"]);
  assert.equal(lookups.blocking.mock.callCount(), 0);
});

test("the maintenance and the lists share the limit of 16 archive lookups at a time", async (t) => {
  await twentyFinds();
  const lookups = watchArchiveLookups(t);
  lookups.hold();

  const sweep = pruneBetterEditionSearch();
  const page = listed("?limit=5");
  await until(() => lookups.inFlight >= 16, "16 archive lookups in flight");
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(lookups.inFlight, 16);

  lookups.release();
  await sweep;
  assert.equal((await page).total, 20);
  assert.equal(lookups.most, 16);
});

test("Home's count is the waiting total, and turning pages reuses the list in its order without looking at the archives again", async (t) => {
  await threeFinds();
  cacheAsTheServerDoes();
  const lookups = watchArchiveLookups(t);

  const first = await listed("?limit=2");
  assert.deepEqual(await waitingCount(), { count: first.total });
  const looked = lookups.calls;
  const second = await listed("?offset=2&limit=2");

  assert.equal(first.total, 3);
  assert.equal(second.total, 3);
  // Newest first; finds stored by one query are listed latest-stored first.
  assert.deepEqual(
    [...first.items, ...second.items].map((item) => item.galleryId),
    ["702", "701", "700"]
  );
  assert.ok(looked > 0);
  assert.equal(lookups.calls, looked, "the second page is the cached list");
});

test("uncached pages reuse ownership and track completed copies even alongside queued retries", async (t) => {
  const searchPage = doujinProviders.hitomi.searchPage;
  assert.ok(searchPage);
  const hitomi = t.mock.fn(searchPage);
  doujinProviders.hitomi.searchPage = hitomi;
  await threeFinds();
  assert.deepEqual(
    hitomi.mock.calls.map(({ arguments: [query] }) => query),
    ["artist:sample_artist uncensored or decensored language:english"]
  );
  assert.equal(await waitingTotal(), 3);
  const prepare = t.mock.method(Database.prototype, "prepare");
  getDb()
    .insert(schema.downloadQueue)
    .values([
      { source: "hitomi", galleryId: "700", status: "completed" },
      { source: "hitomi", galleryId: "700", status: "queued" },
      { source: "hitomi", galleryId: "701", status: "queued" },
    ])
    .run();
  assert.deepEqual(await listedIds(), ["701", "702"]);
  getDb()
    .delete(schema.downloadQueue)
    .where(eq(schema.downloadQueue.status, "completed"))
    .run();
  assert.equal(await waitingTotal(), 3);
  const reads = prepare.mock.calls
    .map(({ arguments: [sql] }) => sql)
    .filter((sql) => /^select /i.test(sql))
    .filter(
      (sql) =>
        /from "?owned_galleries"?/i.test(sql) ||
        (/from "?download_queue"?/i.test(sql) &&
          !/where .*"?id"? in/i.test(sql))
    );
  assert.deepEqual(reads, []);
});

test("finds and Home count revalidate independently and change immediately on dismiss and restore", async () => {
  await threeFinds();
  cacheAsTheServerDoes();
  const paths = ["?limit=1", "/count", "?view=dismissed"];
  const tags = new Map<string, string>();
  for (const [action, total] of [
    [null, 3],
    ["dismiss", 2],
    ["restore", 3],
  ] as const) {
    if (action) await act(action, hitomiFinds("702"));
    for (const suffix of paths) {
      const current = await list(suffix, tags.get(suffix));
      assert.equal(current.status, 200);
      assert.equal(current.headers.get("cache-control"), "no-cache");
      const tag = current.headers.get("etag");
      assert.ok(tag);
      tags.set(suffix, tag);
      const body = await readJson(current);
      assert.equal(
        body.total ?? body.count,
        suffix === "?view=dismissed" ? 3 - total : total
      );
      const unchanged = await list(suffix, tag);
      assert.equal(unchanged.status, 304);
      assert.equal(unchanged.headers.get("etag"), tag);
      assert.equal(await unchanged.text(), "");
    }
    assert.equal(
      (await list("?offset=1&limit=1", tags.get("?limit=1"))).status,
      200
    );
  }
});

test("search writes share a cached view until the lanes settle, but dismissals still apply immediately", async () => {
  archive("3.cbz", "Work Four");
  await threeFinds();
  cacheAsTheServerDoes();
  const hitomi = Promise.withResolvers<void>();
  const nhentai = Promise.withResolvers<void>();
  doujinProviders.hitomi.searchPage = async () => {
    await hitomi.promise;
    return {
      items: [gallery("hitomi", "703", "Work Four [Uncensored]")],
      total: 1,
    };
  };
  doujinProviders.nhentai.searchPage = async () => {
    await nhentai.promise;
    return { items: [], total: 0 };
  };
  let finds = -1;
  const pending = runBetterEditionSearch({
    scope: seriesScope(SERIES_ID),
    log: () => {},
    onProgress: (progress) => {
      finds = progress.newFinds;
    },
  });
  try {
    await until(() => finds === 0, "search started");
    assert.equal(await waitingTotal(), 3);
    await act("dismiss", hitomiFinds("701"));
    assert.deepEqual(await waitingCount(), { count: 2 });
    hitomi.resolve();
    await until(() => finds === 1, "first lane stored a find");
    assert.deepEqual(await waitingCount(), { count: 2 });
  } finally {
    hitomi.resolve();
    nhentai.resolve();
    await pending;
  }
  assert.deepEqual(await listedIds(), ["700", "702", "703"]);
  assert.deepEqual(await waitingCount(), { count: 3 });
});

test("an external deletion appears when the minute-long waiting list expires", async (t) => {
  const [file] = await threeFinds();
  cacheAsTheServerDoes();
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  assert.equal(await waitingTotal(), 3);
  fs.rmSync(file);
  t.mock.timers.tick(55_000);
  assert.deepEqual(await waitingCount(), { count: 3 });
  t.mock.timers.tick(6_000);
  assert.deepEqual(await listedIds(), ["701", "702"]);
});

test("dismissing and restoring change the count and both views at once, and they agree", async () => {
  await threeFinds();
  cacheAsTheServerDoes();
  assert.deepEqual(await waitingCount(), { count: 3 });
  assert.deepEqual(await listedIds("?view=dismissed"), []);

  await act("dismiss", hitomiFinds("700", "702"));

  assert.deepEqual(await waitingCount(), { count: 1 });
  assert.equal(await waitingTotal(), 1);
  assert.deepEqual(await listedIds("?view=dismissed"), ["700", "702"]);

  await act("restore", hitomiFinds("700"));

  assert.deepEqual(await waitingCount(), { count: 2 });
  assert.equal(await waitingTotal(), 2);
  assert.deepEqual(await listedIds("?view=dismissed"), ["702"]);
});

test("a new find is listed and counted at once", async () => {
  // A fourth work with no find yet: the first search finds nothing for it.
  archive("3.cbz", "Work Four");
  await threeFinds();
  cacheAsTheServerDoes();
  assert.deepEqual(await waitingCount(), { count: 3 });

  answers.hitomi = [gallery("hitomi", "703", "Work Four [Uncensored]")];
  await search();

  assert.deepEqual(await waitingCount(), { count: 4 });
  assert.deepEqual(await listedIds(), ["700", "701", "702", "703"]);
});

test("a find leaves the list and the count at once when its gallery finishes downloading", async () => {
  await threeFinds();
  cacheAsTheServerDoes();
  assert.deepEqual(await waitingCount(), { count: 3 });

  // What a completed download records about its gallery.
  const { recordGalleryTags } =
    await import("../src/services/recommendations.js");
  recordGalleryTags("hitomi", {
    source: "hitomi",
    galleryId: "701",
    title: "Work Two [Uncensored]",
    artists: ["Sample Artist"],
    tags: ["uncensored"],
    pages: [],
  });

  assert.deepEqual(await listedIds(), ["700", "702"]);
  assert.deepEqual(await waitingCount(), { count: 2 });
});

test("a deleted series, or a change to the library folders, shows in the list and the count at once", async () => {
  const [first, second] = await threeFinds();
  cacheAsTheServerDoes();
  assert.deepEqual(await waitingCount(), { count: 3 });

  // Deleting a series is a Task that changes archives; each such Task tells
  // the duplicate library when it ends.
  fs.rmSync(first);
  invalidateDuplicateLibrary();

  assert.deepEqual(await listedIds(), ["701", "702"]);
  assert.deepEqual(await waitingCount(), { count: 2 });

  fs.rmSync(second);
  rememberDuplicateLibraryRoots([
    {
      id: 2,
      name: "Moved",
      paths: [seriesDir],
      monitor: false,
      mediaFormat: "other",
    },
  ]);

  assert.deepEqual(await listedIds(), ["702"]);
  assert.deepEqual(await waitingCount(), { count: 1 });
});

test("each Kavita server has its own lists, and switching servers shows the other's at once", async () => {
  await threeFinds();
  cacheAsTheServerDoes();
  assert.deepEqual(await waitingCount(), { count: 3 });

  setKavitaConnection({ baseUrl: "https://other.example", apiKey: "secret" });

  assert.deepEqual(await listed(), { items: [], total: 0 });
  assert.deepEqual(await waitingCount(), { count: 0 });
  assert.equal((await act("dismiss", hitomiFinds("700"))).status, 404);

  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });

  assert.deepEqual(await listedIds(), ["700", "701", "702"]);
  assert.deepEqual(await waitingCount(), { count: 3 });
});

test("a list worked out before a dismissal does not come back after it", async (t) => {
  await threeFinds();
  cacheAsTheServerDoes();
  const lookups = watchArchiveLookups(t);
  lookups.hold();
  const before = listed();
  await until(() => lookups.inFlight > 0, "an archive lookup in flight");

  await act("dismiss", hitomiFinds("700"));
  lookups.release();
  await before;

  assert.deepEqual(await listedIds(), ["701", "702"]);
  assert.deepEqual(await waitingCount(), { count: 2 });
  assert.deepEqual(await listedIds("?view=dismissed"), ["700"]);
});

/** A path as library storage is asked about it. */
const key = (target: unknown) => path.resolve(String(target));
/** Undoes what `watchLibraryStorage()` replaced, after each test. */
const storageWatches: (() => void)[] = [];
afterEach(() => {
  for (const stop of storageWatches.splice(0)) stop();
});

/**
 * Library storage as the maintenance meets it, watched at the filesystem
 * boundary: how often each path is looked up by each kind of call (keyed
 * `<call> <path>`), and how many lookups inside the
 * data directory block the event loop. Lookups of `slowPath` read the disk at
 * once but answer only when `release()` is called, as a slow share does.
 */
function watchLibraryStorage(slowPath?: string) {
  const lookups = new Map<string, number>();
  const seen = { blocking: 0, waiting: 0 };
  let release: (() => void) | undefined;
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  const promises = fs.promises as unknown as Record<
    string,
    (...args: unknown[]) => Promise<unknown>
  >;
  for (const name of ["access", "stat", "lstat", "readdir", "opendir"]) {
    const real = promises[name];
    promises[name] = async (...args) => {
      const file = key(args[0]);
      const lookup = `${name} ${file}`;
      lookups.set(lookup, (lookups.get(lookup) ?? 0) + 1);
      const answer = real.apply(fs.promises, args).then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      if (file === slowPath) {
        seen.waiting++;
        await released;
      }
      const settled = await answer;
      if ("error" in settled) throw settled.error;
      return settled.value;
    };
    storageWatches.push(() => {
      promises[name] = real;
    });
  }
  const sync = fs as unknown as Record<string, (...args: unknown[]) => unknown>;
  for (const name of ["existsSync", "statSync", "lstatSync", "readdirSync"]) {
    const real = sync[name];
    sync[name] = (...args) => {
      if (key(args[0]).startsWith(dataDir)) seen.blocking++;
      return real.apply(fs, args);
    };
    storageWatches.push(() => {
      sync[name] = real;
    });
  }
  return { lookups, seen, release: () => release?.() };
}

test("the maintenance answers requests while it waits on library storage, then deletes the find", async () => {
  archive("meadow.cbz", "Meadow Song");
  const copy = archive("harbour.cbz", "Quiet Harbour");
  answers.hitomi = [gallery("hitomi", "901", "Quiet Harbour [Uncensored]")];
  await search();
  fs.rmSync(copy);
  const storage = watchLibraryStorage(copy);

  const sweep = pruneBetterEditionSearch();
  assert.equal(storage.seen.waiting, 1);
  const status = await api.request("/doujin/better-editions/search");
  assert.equal(status.status, 200);
  storage.release();
  await sweep;

  // The find does not come back with the archive: its row is gone.
  archive("harbour.cbz", "Quiet Harbour");
  assert.deepEqual(await listedIds(), []);
});

test("the maintenance keeps a find that a search refreshed while it waited on library storage", async () => {
  archive("meadow.cbz", "Meadow Song");
  const copy = archive("harbour.cbz", "Quiet Harbour");
  answers.hitomi = [gallery("hitomi", "901", "Quiet Harbour [Uncensored]")];
  await search();
  fs.rmSync(copy);
  const storage = watchLibraryStorage(copy);
  const sweep = pruneBetterEditionSearch();
  assert.equal(storage.seen.waiting, 1);

  // The work is back under another name, and a search finds it a live Owned Copy.
  archive("harbour-restored.cbz", "Quiet Harbour");
  invalidateDuplicateLibrary();
  await search();
  storage.release();
  await sweep;

  assert.deepEqual(await listedIds(), ["901"]);
});

test("the maintenance keeps a downloaded find when a search finds another for its archive while it waits on library storage", async () => {
  archive("lantern.cbz", "The Lantern Keeper | Glass Harbour");
  const copy = archive("harbour.cbz", "Quiet Meadow");
  answers.hitomi = [
    gallery("hitomi", "501", "The Lantern Keeper [Decensored]"),
    gallery("hitomi", "502", "Quiet Meadow [Uncensored]"),
  ];
  await search();
  setDownload("hitomi", "501", "completed");
  fs.rmSync(copy);
  const storage = watchLibraryStorage(copy);
  const sweep = pruneBetterEditionSearch();
  assert.equal(storage.seen.waiting, 1);

  answers.hitomi = [];
  answers.nhentai = [gallery("nhentai", "901", "Glass Harbour [Uncensored]")];
  invalidateDuplicateLibrary();
  await search();
  storage.release();
  await sweep;

  assert.deepEqual(await listedIds(), []);
});

test("the maintenance looks up each archive and library folder once per sweep, without blocking", async () => {
  archive("meadow.cbz", "Meadow Song");
  const harbour = archive("harbour.cbz", "Quiet Harbour");
  const lantern = archive("lantern.cbz", "The Lantern Keeper");
  // Two Doujin Providers each find an upgrade of the harbour archive, and
  // both deleted archives sit in one library folder.
  answers.hitomi = [
    gallery("hitomi", "901", "Quiet Harbour [Uncensored]"),
    gallery("hitomi", "902", "The Lantern Keeper [Uncensored]"),
  ];
  answers.nhentai = [gallery("nhentai", "903", "Quiet Harbour [Uncensored]")];
  await search();
  fs.rmSync(harbour);
  fs.rmSync(lantern);
  const storage = watchLibraryStorage();

  await pruneBetterEditionSearch();

  const looked = [...storage.lookups.keys()];
  for (const file of [harbour, lantern, path.resolve(seriesDir)])
    assert.ok(
      looked.some((lookup) => lookup.endsWith(` ${file}`)),
      file
    );
  assert.deepEqual(
    [...storage.lookups].filter(([, count]) => count > 1),
    []
  );
  assert.equal(storage.seen.blocking, 0);
  archive("harbour.cbz", "Quiet Harbour");
  archive("lantern.cbz", "The Lantern Keeper");
  assert.deepEqual(await listedIds(), []);
});

test("a later sweep looks at library storage afresh", async () => {
  archive("meadow.cbz", "Meadow Song");
  archive("harbour.cbz", "Quiet Harbour");
  answers.hitomi = [gallery("hitomi", "901", "Quiet Harbour [Uncensored]")];
  await search();
  // The share is unmounted: the library's folder is there but empty.
  fs.rmSync(seriesDir, { recursive: true });
  await pruneBetterEditionSearch();

  // The share is back, without the harbour archive.
  fs.mkdirSync(seriesDir);
  archive("meadow.cbz", "Meadow Song");
  await pruneBetterEditionSearch();

  archive("harbour.cbz", "Quiet Harbour");
  assert.deepEqual(await listedIds(), []);
});
