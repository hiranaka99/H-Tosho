/**
 * A Better Edition Search's nHentai lane against the real nHentai adapter,
 * with nHentai and Kavita answered by a stand-in `fetch` (no network). An
 * artist's query reads only the result pages up to the 100-result limit,
 * and still says when the artist has more. Comparing images stays within what
 * nHentai allows, and loses no title match when it refuses.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { scannedChapters } from "./helpers/kavita.js";
import { picture } from "./helpers/pictures.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-nhentai-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const {
  libraryScope,
  listBetterEditionFinds,
  runBetterEditionSearch,
  seriesScope,
} = await import("../src/services/betterEditionSearch.js");
const { invalidateDuplicateLibrary } =
  await import("../src/services/galleryDuplicates.js");
const { setDownloaderSettings, setKavitaConnection, DEFAULT_DOWNLOADER } =
  await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { nhentaiRateLimits } = await import("../src/downloader/nhentai.js");
const { buildZip } = await import("../src/downloader/zip.js");
initDb();

const SERIES_ID = 42;
const PER_PAGE = 25;
const ARTIST = {
  id: 7200,
  type: "artist",
  name: "prolific artist",
  slug: "prolific-artist",
};
const ENGLISH = {
  id: 7160,
  type: "language",
  name: "english",
  slug: "english",
};
const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
let libraryRoot = "";
let seriesDir = "";
/** How many result pages nHentai has for the artist's query. */
let resultPages = 0;
/** The result pages nHentai was asked for, in order. */
let pagesRead: number[];
/** The only results nHentai has, when a test lists them itself. */
let listed: object[] | null;
/** The details nHentai answers with, by gallery ID, and the galleries they were asked for. */
let details: Map<string, () => Response>;
let detailsAsked: string[];
/** What nHentai's image server answers an address with, and the addresses it was asked for. */
let images: Map<string, () => Response>;
let imagesAsked: { url: string; at: number }[];

function json(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

/** One page of nHentai search results by the artist; the reported total is null, as nHentai's schema allows. */
function resultPage(page: number) {
  return {
    result: Array.from({ length: PER_PAGE }, (_, index) => {
      const id = 800_000 + page * PER_PAGE + index;
      return {
        id,
        english_title:
          id === 800_000 + 2 * PER_PAGE
            ? "The Lantern Keeper [Uncensored]"
            : `Unrelated Work ${id}`,
        thumbnail: `galleries/m${id}/thumb.webp`,
        num_pages: 20,
        tag_ids: [ARTIST.id, ENGLISH.id],
      };
    }),
    num_pages: resultPages,
    per_page: PER_PAGE,
    total: null,
  };
}

const refused = () => new Response("slow down", { status: 429 });
const shown = async (seed: number) => {
  const bytes = new Uint8Array(await picture(seed, { width: 200 }));
  return () =>
    new Response(bytes, { headers: { "Content-Type": "image/jpeg" } });
};
const seeds = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => from + index);

/** A result by the artist whose cover, and whose pages where nHentai gives its details, show the pictures of these seeds. */
async function listGallery(
  id: string,
  title: string,
  cover: number,
  pages?: readonly number[]
): Promise<void> {
  (listed ??= []).push({
    id: Number(id),
    english_title: title,
    thumbnail: `galleries/m${id}/thumb.webp`,
    num_pages: 20,
    tag_ids: [ARTIST.id, ENGLISH.id],
  });
  images.set(
    `https://t1.nhentai.net/galleries/m${id}/cover.webp`,
    await shown(cover)
  );
  if (!pages) return;
  const list = pages.map((_, index) => ({
    number: index + 1,
    path: `galleries/m${id}/${index + 1}.jpg`,
    thumbnail: `galleries/m${id}/${index + 1}t.webp`,
    width: 1280,
    height: 1810,
  }));
  for (const [index, seed] of pages.entries())
    images.set(
      `https://t1.nhentai.net/${list[index].thumbnail}`,
      await shown(seed)
    );
  details.set(id, () => json({ num_pages: list.length, pages: list }));
}

/** What each find's match rests on. */
const evidence = async () =>
  Object.fromEntries(
    (await listBetterEditionFinds()).map((find) => [
      find.galleryId,
      find.ownedCopies.map((copy) => copy.match),
    ])
  );

/** A censored copy by the artist, with ComicInfo metadata, in the searched series. */
function archive(
  name: string,
  title: string,
  pages: readonly Buffer[] = Array.from({ length: 20 }, () =>
    Buffer.from("image")
  )
): void {
  const xml = `<Title>${title}</Title><Artist>Prolific Artist</Artist><LanguageISO>en</LanguageISO>`;
  fs.writeFileSync(
    path.join(seriesDir, name),
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(`<ComicInfo>${xml}</ComicInfo>`),
      },
      ...pages.map((data, index) => ({
        name: `${String(index + 1).padStart(3, "0")}.jpg`,
        data,
      })),
    ])
  );
}

const run = () =>
  runBetterEditionSearch({ scope: seriesScope(SERIES_ID), log: () => {} });

/** A search of the whole library, which skips what an earlier one remembers. */
const runLibrary = () =>
  runBetterEditionSearch({ scope: libraryScope([1]), log: () => {} });

const nhentaiSummary = (summary: Awaited<ReturnType<typeof run>>) =>
  summary.providers.find((provider) => provider.source === "nhentai");

beforeEach(() => {
  for (const table of [
    schema.downloadQueue,
    schema.ownedGalleries,
    schema.galleryTags,
    schema.keyValueStore,
    schema.betterEditionFinds,
    schema.betterEditionSearched,
    schema.imageFingerprints,
  ])
    getDb().delete(table).run();
  // Reopening drops in-memory duplicate state, as a restart would.
  closeDb();
  for (const cls of [
    "search",
    "listing",
    "gallery",
    "tags",
    "suggest",
    "image",
  ] as const) {
    nhentaiRateLimits.intervalMs[cls] = 0;
    nhentaiRateLimits.anonIntervalMs[cls] = 0;
  }
  nhentaiRateLimits.backoffBaseMs = 1;
  nhentaiRateLimits.minAnyGapMs = 0;
  nhentaiRateLimits.imagePauseMs = 0;
  libraryRoot = fs.mkdtempSync(path.join(dataDir, "library-"));
  seriesDir = path.join(libraryRoot, "Sample Series");
  fs.mkdirSync(seriesDir);
  archive("lantern.cbz", "The Lantern Keeper");
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: fs.mkdtempSync(path.join(dataDir, "downloads-")),
  });
  pagesRead = [];
  listed = null;
  details = new Map();
  detailsAsked = [];
  images = new Map();
  imagesAsked = [];
  globalThis.fetch = (async (input: unknown) => {
    const url = new URL(String(input));
    if (url.hostname === "kavita.example") {
      if (url.pathname === "/api/Library/libraries")
        return json([
          { id: 1, name: "Doujinshi", type: 0, folders: [libraryRoot] },
        ]);
      if (url.pathname === "/api/Search/chapters-by-series")
        return json(scannedChapters(seriesDir));
      if (url.pathname === `/api/Series/${SERIES_ID}`)
        return json({
          id: SERIES_ID,
          libraryId: 1,
          name: "Sample Series",
          folderPath: seriesDir,
        });
    }
    if (url.pathname === "/api/v2/cdn")
      return json({
        image_servers: ["https://i1.nhentai.net"],
        thumb_servers: ["https://t1.nhentai.net"],
      });
    if (url.pathname === "/api/v2/tags/ids") return json([ARTIST, ENGLISH]);
    if (url.pathname === "/api/v2/search") {
      const page = Number(url.searchParams.get("page"));
      pagesRead.push(page);
      return json(
        listed
          ? {
              result: listed,
              num_pages: 1,
              per_page: PER_PAGE,
              total: listed.length,
            }
          : resultPage(page)
      );
    }
    const gallery = /^\/api\/v2\/galleries\/(\d+)$/.exec(url.pathname)?.[1];
    if (gallery) {
      detailsAsked.push(gallery);
      const answer = details.get(gallery);
      if (answer) return answer();
    }
    if (url.hostname === "t1.nhentai.net") {
      imagesAsked.push({ url: url.href, at: performance.now() });
      return images.get(url.href)?.() ?? new Response("", { status: 404 });
    }
    throw new Error(`Unexpected network request: ${String(input)}`);
  }) as typeof fetch;
  // Only the nHentai lane is under test; the other Doujin Providers find nothing.
  for (const source of ["hitomi", "ehentai"] as const)
    doujinProviders[source] = {
      ...originalProviders[source],
      // No images to compare: these tests are about the queries.
      getSmallPages: undefined,
      async searchPage() {
        return { items: [], total: 0 };
      },
    };
  invalidateDuplicateLibrary();
});
afterEach(() => {
  Object.assign(doujinProviders, originalProviders);
  globalThis.fetch = originalFetch;
});
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("an artist with more than 100 nHentai results reads only the pages up to 100 and is named in the summary", async () => {
  resultPages = 8;

  const summary = await run();

  assert.deepEqual(
    pagesRead,
    [1, 2, 3, 4],
    "the last result page is not read just to count the results"
  );
  assert.deepEqual(nhentaiSummary(summary), {
    source: "nhentai",
    artistsSearched: 1,
    limitReached: ["Prolific Artist"],
  });
  assert.deepEqual(
    (await listBetterEditionFinds()).map((find) => find.galleryId),
    [String(800_000 + 2 * PER_PAGE)]
  );
});

test("an artist with exactly 100 nHentai results is not named as cut short", async () => {
  resultPages = 4;

  const summary = await run();

  assert.deepEqual(
    pagesRead.toSorted((a, b) => a - b),
    [1, 2, 3, 4]
  );
  assert.deepEqual(nhentaiSummary(summary), {
    source: "nhentai",
    artistsSearched: 1,
    limitReached: [],
  });
});

/** The copy as the picture tests need it: cover picture 100, then pictures 101 to 119. */
async function picturedCopy(): Promise<void> {
  archive(
    "lantern.cbz",
    "The Lantern Keeper",
    await Promise.all(seeds(100, 20).map((seed) => picture(seed)))
  );
}

test("a gallery's details are asked for only when its pages are needed, and then also give the find's page size", async () => {
  await picturedCopy();
  await listGallery("901", "The Lantern Keeper [Uncensored]", 100);
  await listGallery("902", "Night Signals [Uncensored]", 100, seeds(100, 20));
  await listGallery("903", "Quiet Orbit [Uncensored]", 300);

  await run();

  assert.deepEqual(detailsAsked, ["902"]);
  assert.deepEqual(await evidence(), { "901": ["cover"], "902": ["pages"] });
  const finds = await listBetterEditionFinds();
  const found = (id: string) => finds.find((find) => find.galleryId === id)!;
  assert.deepEqual(found("902").pageSize, { width: 1280, height: 1810 });
  assert.ok(found("902").ownedCopies[0].pageSize);
  assert.equal(found("901").pageSize, undefined);
});

test("a gallery whose details are gone, or list no page thumbnails, doesn't make its artist's query repeat", async () => {
  await picturedCopy();
  await listGallery("901", "The Lantern Keeper [Uncensored]", 300, []);
  const unlisted = details.get("901")!;
  for (const answer of [
    () => new Response("", { status: 404 }),
    () => new Response("", { status: 410 }),
    unlisted,
  ]) {
    details.set("901", answer);
    await runLibrary();
    // From now on its cover is known, and its details are all there is to ask for.
    getDb().delete(schema.betterEditionSearched).run();
    await runLibrary();
    pagesRead = [];

    await runLibrary();

    assert.deepEqual(pagesRead, []);
    getDb().delete(schema.betterEditionSearched).run();
  }
});

test("once nHentai refuses an image, none is asked for until a while later, and no find is lost", async () => {
  await picturedCopy();
  await listGallery("901", "The Lantern Keeper [Uncensored]", 100);
  await listGallery("902", "Night Signals [Uncensored]", 100, seeds(100, 20));
  const firstPage = [...images.keys()].filter((url) => url.endsWith("t.webp"));
  const answers = new Map(images);
  for (const url of firstPage) images.set(url, refused);
  nhentaiRateLimits.imagePauseMs = 60_000;

  await runLibrary();

  assert.deepEqual(await evidence(), { "901": ["cover"] });
  const pagesAsked = () =>
    imagesAsked.filter(({ url }) => firstPage.includes(url)).length;
  // At most four were underway at once.
  assert.ok(pagesAsked() >= 1 && pagesAsked() <= 4, String(pagesAsked()));

  // The pause outlasts the search, and the artist isn't remembered as searched.
  for (const [url, image] of answers) images.set(url, image);
  imagesAsked = [];
  await runLibrary();
  assert.deepEqual(imagesAsked, []);
  assert.deepEqual(await evidence(), { "901": ["cover"] });

  nhentaiRateLimits.imagePauseMs = 0;
  await runLibrary();
  assert.deepEqual(await evidence(), { "901": ["cover"], "902": ["pages"] });
});

test("once nHentai refuses gallery details, page checks ask for none until a while later, title matches are kept, and the user's own requests go through", async () => {
  await picturedCopy();
  const ids = ["901", "902", "903", "904", "905", "906"];
  for (const id of ids)
    await listGallery(
      id,
      "The Lantern Keeper [Uncensored]",
      300,
      seeds(100, 20)
    );
  const answers = new Map(details);
  for (const id of ids) details.set(id, refused);
  nhentaiRateLimits.imagePauseMs = 60_000;

  const summary = await runLibrary();

  assert.equal(detailsAsked.length, 1);
  assert.equal(summary.galleriesNotCompared, ids.length);
  assert.equal(nhentaiSummary(summary)?.failed, undefined);
  assert.deepEqual(
    await evidence(),
    Object.fromEntries(ids.map((id) => [id, ["title"]]))
  );

  // The pause outlasts the search, and holds up nobody else.
  for (const [id, answer] of answers) details.set(id, answer);
  detailsAsked = [];
  await runLibrary();
  assert.deepEqual(detailsAsked, []);
  assert.equal(
    (await doujinProviders.nhentai.getGallery("901")).pages.length,
    20
  );

  nhentaiRateLimits.imagePauseMs = 0;
  // The artist wasn't remembered as searched.
  await runLibrary();
  assert.deepEqual(
    await evidence(),
    Object.fromEntries(ids.map((id) => [id, ["pages"]]))
  );
});

test("a gallery the user opens waits for at most one page check", async () => {
  await picturedCopy();
  for (const id of ["901", "902", "903", "904", "905"])
    await listGallery(
      id,
      "The Lantern Keeper [Uncensored]",
      300,
      seeds(100, 20)
    );
  nhentaiRateLimits.intervalMs.gallery = 40;
  details.set("950", details.get("901")!);
  let opened: Promise<unknown> | undefined;
  for (const id of ["901", "902", "903", "904", "905"]) {
    const answer = details.get(id)!;
    details.set(id, () => {
      opened ??= doujinProviders.nhentai.getGallery("950");
      return answer();
    });
  }

  await run();
  await opened;

  const before = detailsAsked.indexOf("950");
  // The page check underway when the user asked, and one that was waiting.
  assert.ok(before >= 1 && before <= 2, detailsAsked.join(", "));
  assert.equal(detailsAsked.length, 6);
});

test("nHentai's images are asked for no faster than its limit allows", async () => {
  await picturedCopy();
  for (const id of ["901", "902", "903", "904", "905"])
    await listGallery(id, "The Lantern Keeper [Uncensored]", 100);
  nhentaiRateLimits.intervalMs.image = 60;

  await run();

  const gaps = imagesAsked
    .slice(1)
    .map(({ at }, index) => at - imagesAsked[index].at);
  assert.equal(gaps.length, 4);
  // A timer may fire a little early.
  assert.ok(
    gaps.every((gap) => gap >= 50),
    gaps.join(", ")
  );
});
