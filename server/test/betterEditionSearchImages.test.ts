/**
 * Comparing covers and pages in a Better Edition Search: real searches over
 * real archives with generated pictures, stand-in Doujin Providers and a stand-in
 * network that answers the image requests.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { inflateRawSync } from "node:zlib";
import { eq, sql } from "drizzle-orm";
import sharp from "sharp";
import type { DoujinSource } from "../src/contracts/doujin.js";
import { doujinProviderDescriptors } from "../src/contracts/doujinProviders/index.js";
import { downloadState, takesCareOfCopy } from "../src/contracts/downloads.js";
import type { DoujinSearchResult, SmallPage } from "../src/downloader/types.js";
import { scannedChapters } from "./helpers/kavita.js";
import { drawing, nearlyBlank, picture } from "./helpers/pictures.js";
import { until } from "./helpers/waiting.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-images-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const {
  dismissBetterEditionFinds,
  libraryScope,
  listBetterEditionFinds,
  pruneBetterEditionSearch,
  runBetterEditionSearch,
  seriesScope,
} = await import("../src/services/betterEditionSearch.js");
const { invalidateDuplicateLibrary } =
  await import("../src/services/galleryDuplicates.js");
const {
  DEFAULT_DOWNLOADER,
  setDoujinFeatures,
  setDownloaderSettings,
  setKavitaConnection,
} = await import("../src/services/settings.js");
const { hasWarnings } = await import("../src/contracts/jobAttention.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { saveEhentaiAccount, getAccountRevision, removeEhentaiAccount } =
  await import("../src/services/ehentaiAccount.js");
const { coverCacheSettled } = await import("../src/downloader/coverFetch.js");
const { nhentaiRateLimits } = await import("../src/downloader/nhentai.js");
const { buildZip } = await import("../src/downloader/zip.js");
initDb();
nhentaiRateLimits.intervalMs.image = 0;
nhentaiRateLimits.minAnyGapMs = 0;

const SERIES_ID = 42;
const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
const originalOpen = fs.promises.open;
let libraryRoot = "";
let otherLibraryRoot = "";
let seriesDir = "";
/** What each stand-in Doujin Provider answers a query with. */
let answers: Partial<
  Record<DoujinSource, (query: string) => DoujinSearchResult[]>
>;
/** How many queries each stand-in received. */
let queries: Record<DoujinSource, number>;
/** What the stand-in network answers an image address with; anything else fails. */
let images: Map<
  string,
  Buffer | ((signal: AbortSignal | undefined) => Promise<Response> | Response)
>;
/** Every image request, in order, with the Referer it carried. */
let requested: { url: string; referer: string | null }[];
/** The small pages stand-in Hitomi and nHentai list, by gallery ID; they fail for any other gallery. */
let smallPages: Map<string, SmallPage[]>;
/** The galleries whose pages were asked for, in order. */
let pagesAsked: string[];
/** Every piece of an archive read since the test asked. */
let archiveReads: Buffer[];
/** The archives opened since the test asked, by file name. */
let opened: string[];
let nextCover = 0;

/** An archive in the searched series whose first page is `cover`; its other pages are unreadable unless given. */
function archive(
  name: string,
  cover: Buffer,
  {
    title = "The Lantern Keeper",
    artist = "Sample Artist",
    inside = Array.from({ length: 19 }, () => Buffer.from("page")),
  }: { title?: string; artist?: string; inside?: Buffer[] } = {},
  dir = seriesDir
): string {
  const file = path.join(dir, name);
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          `<ComicInfo><Title>${title}</Title><Artist>${artist}</Artist><LanguageISO>en</LanguageISO></ComicInfo>`
        ),
      },
      ...[cover, ...inside].map((data, index) => ({
        name: `${String(index + 1).padStart(3, "0")}.jpg`,
        data,
      })),
    ])
  );
  return file;
}

function gallery(
  source: DoujinSource,
  galleryId: string,
  patch: Partial<DoujinSearchResult> = {}
): DoujinSearchResult {
  return {
    source,
    galleryId,
    title: "The Lantern Keeper [Decensored]",
    artists: ["Sample Artist"],
    language: "english",
    pageCount: 20,
    tags: [],
    ...patch,
  };
}

/** A Hitomi cover: the address a search result carries, and its small thumbnail's. */
function hitomiCover() {
  const hash = createHash("sha256")
    .update(`cover ${++nextCover}`)
    .digest("hex");
  return {
    coverUrl: `https://w1.gold-usergeneratedcontent.net/1712345678/77/${hash}.webp`,
    small: `https://tn.gold-usergeneratedcontent.net/webpsmallsmalltn/${hash.at(-1)}/${hash.slice(-3, -1)}/${hash}.webp`,
  };
}

/** Pictures by seed, each made once: as an archive's pages, and as small ones. */
type Page = Awaited<ReturnType<typeof picture>>;
const largePictures = new Map<number, Promise<Page>>();
const smallPictures = new Map<number, Promise<Page>>();
function pictures(
  seeds: readonly number[],
  made = largePictures,
  options: Parameters<typeof picture>[1] = { width: 360 }
): Promise<Page[]> {
  return Promise.all(
    seeds.map((seed) => {
      const known = made.get(seed) ?? picture(seed, options);
      made.set(seed, known);
      return known;
    })
  );
}
/** How often each of these pages was read from an archive since the test asked. */
function timesRead(pages: readonly Buffer[]): number[] {
  // An archive stores a page as it is, or deflated.
  const contents = archiveReads.flatMap((read) => {
    try {
      return [read, inflateRawSync(read)];
    } catch {
      return [read];
    }
  });
  return pages.map(
    (page) => contents.filter((content) => content.equals(page)).length
  );
}

const seeds = (from: number, count: number) =>
  Array.from({ length: count }, (_, index) => from + index);

/** Have the Doujin Provider list small pages for a gallery, showing the pictures of these seeds. Returns their addresses. */
async function listPages(
  galleryId: string,
  shown: readonly number[],
  address = () => hitomiCover().small
): Promise<string[]> {
  const files = await pictures(shown, smallPictures, {
    format: "webp",
    quality: 60,
    width: 100,
  });
  const urls = files.map((bytes) => {
    const url = address();
    images.set(url, bytes);
    return url;
  });
  smallPages.set(
    galleryId,
    urls.map((url) => ({ url }))
  );
  return urls;
}

/** What an address answers while the Doujin Provider is down. */
const outage = () => new Response("busy", { status: 503 });

const nhentaiCover = () =>
  `https://t1.nhentai.net/galleries/${++nextCover}/thumb.webp`;
const ehentaiCover = () => `https://ehgt.org/w/01/${++nextCover}.webp`;

const run = (
  options: Partial<Parameters<typeof runBetterEditionSearch>[0]> = {}
) =>
  runBetterEditionSearch({
    scope: seriesScope(SERIES_ID),
    log: () => {},
    ...options,
  });

/** Leave the kept fingerprints as an update that raises their version meets them: made with the version before. */
const raiseFingerprintVersion = () =>
  getDb().run(sql.raw("UPDATE image_fingerprints SET version = version - 1"));

/** What each find's match rests on, for each Owned Copy it names. */
async function evidence(): Promise<Record<string, (string | undefined)[]>> {
  return Object.fromEntries(
    (await listBetterEditionFinds()).map((find) => [
      `${find.source}:${find.galleryId}`,
      find.ownedCopies.map((copy) => copy.match),
    ])
  );
}

/** What the only find's match rests on, by the folder of the Owned Copy. */
async function matches(): Promise<Map<string, string | undefined>> {
  const [find] = await listBetterEditionFinds();
  return new Map(
    find.ownedCopies.map((copy) => [path.dirname(copy.path!), copy.match])
  );
}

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
  setDoujinFeatures(true);
  libraryRoot = fs.mkdtempSync(path.join(dataDir, "library-"));
  otherLibraryRoot = fs.mkdtempSync(path.join(dataDir, "other-library-"));
  seriesDir = path.join(libraryRoot, "Sample Series");
  fs.mkdirSync(seriesDir);
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: fs.mkdtempSync(path.join(dataDir, "downloads-")),
  });
  answers = {};
  queries = { hitomi: 0, nhentai: 0, ehentai: 0 };
  images = new Map();
  requested = [];
  opened = [];
  smallPages = new Map();
  pagesAsked = [];
  archiveReads = [];
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        { id: 1, name: "Doujinshi", type: 0, folders: [libraryRoot] },
        { id: 2, name: "Others", type: 0, folders: [otherLibraryRoot] },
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
    requested.push({ url, referer: new Headers(init?.headers).get("referer") });
    const image = images.get(url);
    if (typeof image === "function") return image(init?.signal ?? undefined);
    return image
      ? new Response(new Uint8Array(image), {
          headers: { "Content-Type": "image/webp" },
        })
      : new Response("missing", { status: 404 });
  };
  fs.promises.open = (async (...args: Parameters<typeof originalOpen>) => {
    const file = String(args[0]);
    const handle = await originalOpen(...args);
    if (!file.endsWith(".cbz")) return handle;
    opened.push(path.basename(file));
    const read = handle.read.bind(handle) as (
      ...given: unknown[]
    ) => Promise<{ bytesRead: number; buffer: Buffer }>;
    handle.read = (async (...given: unknown[]) => {
      const result = await read(...given);
      archiveReads.push(result.buffer);
      return result;
    }) as typeof handle.read;
    return handle;
  }) as typeof originalOpen;
  for (const source of ["hitomi", "nhentai", "ehentai"] as const)
    doujinProviders[source] = {
      ...originalProviders[source],
      async getGallery() {
        throw new Error("Comparing images asks for no gallery");
      },
      async searchPage(query) {
        queries[source]++;
        const items = answers[source]?.(query) ?? [];
        return { items, total: items.length };
      },
    };
  for (const source of ["hitomi", "nhentai"] as const)
    doujinProviders[source].getSmallPages = async (galleryId) => {
      pagesAsked.push(galleryId);
      const pages = smallPages.get(galleryId);
      if (!pages) throw new Error(`${source} did not answer`);
      return pages;
    };
  invalidateDuplicateLibrary();
});
afterEach(async () => {
  if (getAccountRevision() > 0) removeEhentaiAccount(getAccountRevision());
  await coverCacheSettled();
  Object.assign(doujinProviders, originalProviders);
  globalThis.fetch = originalFetch;
  fs.promises.open = originalOpen;
});
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("a find with the copy's cover, re-encoded and resized, says the cover matches, and one with another cover rests on its title", async () => {
  archive("lantern.cbz", await picture(1));
  const same = hitomiCover();
  const other = hitomiCover();
  images.set(
    same.small,
    await picture(1, { format: "webp", quality: 60, width: 100 })
  );
  images.set(other.small, await picture(2, { format: "webp", width: 100 }));
  answers.hitomi = () => [
    gallery("hitomi", "501", { coverUrl: same.coverUrl }),
    gallery("hitomi", "502", { coverUrl: other.coverUrl }),
  ];

  await run();

  assert.deepEqual(await evidence(), {
    "hitomi:501": ["cover"],
    "hitomi:502": ["title"],
  });
  // Hitomi's small thumbnails, not the full-size covers, with its Referer.
  assert.deepEqual(
    requested.map(({ url }) => url).toSorted(),
    [same.small, other.small].toSorted()
  );
  assert.ok(requested.every(({ referer }) => referer === "https://hitomi.la/"));
});

test("nHentai and E-Hentai finds are compared by the cover their search listed", async () => {
  saveEhentaiAccount({
    site: "e-hentai",
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  archive("lantern.cbz", await picture(1));
  const nhentai = nhentaiCover();
  const ehentai = `https://ehgt.org/w/01/${++nextCover}.webp`;
  for (const url of [nhentai, ehentai])
    images.set(url, await picture(1, { format: "webp", width: 250 }));
  answers.nhentai = () => [gallery("nhentai", "601", { coverUrl: nhentai })];
  answers.ehentai = () => [
    gallery("ehentai", "701-abcdef0123", { coverUrl: ehentai }),
  ];

  await run();

  assert.deepEqual(await evidence(), {
    "nhentai:601": ["cover"],
    "ehentai:701-abcdef0123": ["cover"],
  });
  // Nothing else was asked for: no page costs E-Hentai image quota.
  assert.deepEqual(
    requested.map(({ url }) => url).toSorted(),
    [nhentai, ehentai].toSorted()
  );
});

test("each Owned Copy a find improves on has its own evidence, and its archive is read once however many finds name it", async () => {
  archive("a-other.cbz", await picture(2));
  archive("b-same.cbz", await picture(1));
  archive("c-unrelated.cbz", await picture(3), { title: "The Harbour Light" });
  const bytes = [
    fs.readFileSync(path.join(seriesDir, "a-other.cbz")),
    fs.readFileSync(path.join(seriesDir, "b-same.cbz")),
  ];
  const covers = [hitomiCover(), hitomiCover()];
  for (const { small } of covers)
    images.set(small, await picture(1, { format: "webp", width: 100 }));
  const nhentai = nhentaiCover();
  images.set(nhentai, await picture(1, { format: "webp", width: 250 }));
  answers.hitomi = () => {
    // The library scan has read every archive by now.
    opened = [];
    return covers.map(({ coverUrl }, index) =>
      gallery("hitomi", `50${index}`, { coverUrl })
    );
  };
  answers.nhentai = () => [gallery("nhentai", "601", { coverUrl: nhentai })];

  await run();

  assert.deepEqual(await evidence(), {
    "hitomi:500": ["title", "cover"],
    "hitomi:501": ["title", "cover"],
    "nhentai:601": ["title", "cover"],
  });
  // The third is compared too, in case it is the same work under another title.
  assert.deepEqual(opened.toSorted(), [
    "a-other.cbz",
    "b-same.cbz",
    "c-unrelated.cbz",
  ]);
  assert.deepEqual(
    [
      fs.readFileSync(path.join(seriesDir, "a-other.cbz")),
      fs.readFileSync(path.join(seriesDir, "b-same.cbz")),
    ],
    bytes
  );
});

test("a cover that fails once is fetched again, and one that keeps failing leaves the title match without opening an archive", async () => {
  archive("lantern.cbz", await picture(1));
  archive("harbour.cbz", await picture(2), {
    title: "The Harbour Light",
    artist: "Artist Two",
  });
  const flaky = nhentaiCover();
  const missing = nhentaiCover();
  const bytes = new Uint8Array(await picture(1, { format: "webp" }));
  let failed = false;
  images.set(flaky, () => {
    if (failed)
      return new Response(bytes, { headers: { "Content-Type": "image/webp" } });
    failed = true;
    return new Response("busy", { status: 503 });
  });
  answers.nhentai = (query) => {
    // The library scan has read every archive by now.
    if (queries.nhentai === 1) opened = [];
    return query.includes("Artist Two")
      ? [
          gallery("nhentai", "602", {
            title: "The Harbour Light [Uncensored]",
            artists: ["Artist Two"],
            coverUrl: missing,
          }),
        ]
      : [
          gallery("nhentai", "601", { coverUrl: flaky }),
          gallery("nhentai", "603", { coverUrl: undefined }),
        ];
  };

  const summary = await run();

  assert.deepEqual(await evidence(), {
    "nhentai:601": ["cover"],
    "nhentai:602": ["title"],
    "nhentai:603": ["title"],
  });
  assert.equal(requested.filter(({ url }) => url === flaky).length, 2);
  assert.equal(requested.filter(({ url }) => url === missing).length, 2);
  assert.deepEqual(opened, ["lantern.cbz"]);
  // Not a failed query: the search completes without a warning.
  assert.equal(summary.newFinds, 3);
  assert.ok(
    summary.providers.every((provider) => provider.failed === undefined)
  );
});

test("an Owned Copy whose cover cannot be read keeps its title match", async () => {
  archive("lantern.cbz", Buffer.from("not an image"));
  const { coverUrl, small } = hitomiCover();
  images.set(small, await picture(1, { format: "webp", width: 100 }));
  answers.hitomi = () => [gallery("hitomi", "501", { coverUrl })];

  assert.equal((await run()).newFinds, 1);

  assert.deepEqual(await evidence(), { "hitomi:501": ["title"] });
});

let hugeJpegCache: Promise<Buffer> | null = null;
const hugeJpeg = () =>
  (hugeJpegCache ??= sharp({
    create: {
      width: 8_000,
      height: 8_000,
      channels: 3,
      background: { r: 128, g: 128, b: 128 },
    },
  })
    .jpeg({ quality: 20 })
    .toBuffer());

let hugeAvifCache: Promise<Buffer> | null = null;
const hugeAvifBuffer = () =>
  (hugeAvifCache ??= sharp({
    create: {
      width: 5_100,
      height: 5_100,
      channels: 3,
      background: { r: 128, g: 128, b: 128 },
    },
  })
    .avif({ effort: 0, quality: 10 })
    .toBuffer());

test("an image too large to decode safely is not compared", async () => {
  const huge = await hugeJpeg();
  // AVIF needs far more memory per pixel than the other formats.
  const hugeAvif = await hugeAvifBuffer();
  const plain = await picture(1, { format: "webp", width: 100 });
  archive("a-huge.cbz", huge);
  archive("b-huge-avif.cbz", hugeAvif);
  archive("c-plain.cbz", plain);
  const { coverUrl, small } = hitomiCover();
  images.set(small, plain);
  answers.hitomi = () => [gallery("hitomi", "501", { coverUrl })];

  await run();

  assert.deepEqual(await evidence(), {
    "hitomi:501": ["title", "title", "cover"],
  });
});

test("two covers with next to nothing on them don't count as matching", async () => {
  archive("lantern.cbz", await nearlyBlank(1));
  const covers = [hitomiCover(), hitomiCover()];
  images.set(covers[0].small, await nearlyBlank(1));
  images.set(covers[1].small, await nearlyBlank(2));
  answers.hitomi = () =>
    covers.map(({ coverUrl }, index) =>
      gallery("hitomi", `50${index}`, { coverUrl })
    );

  const uncertain = { "hitomi:500": ["title"], "hitomi:501": ["title"] };
  await run();
  assert.deepEqual(await evidence(), uncertain);

  // Nor when the next search reuses what this one saw.
  getDb().delete(schema.betterEditionFinds).run();
  assert.deepEqual((await searchAgain()).images, []);
  assert.deepEqual(await evidence(), uncertain);
});

test("only raster pictures are read, whatever type or name they come with", async () => {
  archive("a-vector.cbz", drawing(1));
  archive("b-lantern.cbz", await picture(1));
  const vector = hitomiCover();
  const covers: ReturnType<typeof hitomiCover>[] = [];
  // The stand-in network calls everything image/webp.
  images.set(vector.small, drawing(1));
  for (const format of ["jpeg", "png", "webp", "avif", "gif"] as const) {
    const cover = hitomiCover();
    images.set(cover.small, await picture(1, { format, width: 200 }));
    covers.push(cover);
  }
  answers.hitomi = () =>
    [vector, ...covers].map(({ coverUrl }, index) =>
      gallery("hitomi", `50${index}`, { coverUrl })
    );

  await run();

  const raster = ["title", "cover"];
  assert.deepEqual(await evidence(), {
    "hitomi:500": ["title", "title"],
    "hitomi:501": raster,
    "hitomi:502": raster,
    "hitomi:503": raster,
    "hitomi:504": raster,
    "hitomi:505": raster,
  });
});

test("covers are fetched only from the hosts the media proxy allows, redirects included", async () => {
  archive("lantern.cbz", await picture(1));
  const redirecting = nhentaiCover();
  const elsewhere = "https://intranet.example/cover.webp";
  images.set(
    redirecting,
    () => new Response(null, { status: 302, headers: { Location: elsewhere } })
  );
  images.set(elsewhere, await picture(1, { format: "webp" }));
  answers.nhentai = () => [
    gallery("nhentai", "601", { coverUrl: redirecting }),
    gallery("nhentai", "602", { coverUrl: elsewhere }),
  ];

  await run();

  assert.deepEqual(await evidence(), {
    "nhentai:601": ["title"],
    "nhentai:602": ["title"],
  });
  assert.ok(!requested.some(({ url }) => url === elsewhere));
});

test("at most four covers are fetched at once from one Doujin Provider", async () => {
  archive("lantern.cbz", await picture(1));
  const bytes = new Uint8Array(await picture(1, { format: "webp" }));
  let underway = 0;
  let most = 0;
  const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
  answers.nhentai = () =>
    Array.from({ length: 12 }, (_, index) => {
      const coverUrl = nhentaiCover();
      images.set(coverUrl, async () => {
        most = Math.max(most, ++underway);
        await answered;
        underway--;
        return new Response(bytes, {
          headers: { "Content-Type": "image/webp" },
        });
      });
      return gallery("nhentai", `6${index}`, { coverUrl });
    });

  const search = run();
  try {
    // No cover is answered before four are waiting, however slow the machine.
    await until(() => underway >= 4, "four covers to be requested");
    // Time for a fifth request, which must not come.
    await new Promise((resolve) => setTimeout(resolve, 50));
  } finally {
    answer();
    await search;
  }

  assert.equal(requested.length, 12);
  assert.equal(most, 4);
});

test("cancelling stops the image requests, keeps the finds and leaves the copies to be compared by the next search", async () => {
  archive("one.cbz", await picture(1), {
    title: "The Harbour Light",
    artist: "Artist One",
  });
  archive("two.cbz", await picture(2), { artist: "Artist Two" });
  const first = nhentaiCover();
  const second = nhentaiCover();
  const cover = await picture(2, { format: "webp" });
  images.set(first, await picture(1, { format: "webp" }));
  let aborted = false;
  // Never answers: only cancelling ends the request.
  images.set(
    second,
    (signal) =>
      new Promise<Response>((_resolve, reject) =>
        signal?.addEventListener("abort", () => {
          aborted = true;
          reject(new DOMException("This operation was aborted", "AbortError"));
        })
      )
  );
  answers.nhentai = (query) =>
    query.includes("Artist One")
      ? [
          gallery("nhentai", "601", {
            title: "The Harbour Light [Uncensored]",
            artists: ["Artist One"],
            coverUrl: first,
          }),
        ]
      : [
          gallery("nhentai", "602", {
            artists: ["Artist Two"],
            coverUrl: second,
          }),
        ];
  const controller = new AbortController();
  const checkCancelled = () => {
    if (controller.signal.aborted) throw new Error("Cancelled");
  };
  const scope = libraryScope([1]);

  const search = run({ scope, signal: controller.signal, checkCancelled });
  const outcome = assert.rejects(search, /^Error: Cancelled$/);
  await until(
    () => requested.some(({ url }) => url === second),
    "the second cover to be requested"
  );
  controller.abort();
  await outcome;

  assert.ok(aborted, "the request was cancelled");
  assert.deepEqual(await evidence(), {
    "nhentai:601": ["cover"],
    "nhentai:602": ["title"],
  });

  images.set(second, cover);
  queries.nhentai = 0;
  await run({ scope });

  assert.equal(queries.nhentai, 1, "only the second artist is searched again");
  assert.deepEqual(await evidence(), {
    "nhentai:601": ["cover"],
    "nhentai:602": ["cover"],
  });
});

test("a find from before images were compared has no evidence until a search sees it again, which keeps it dismissed", async () => {
  const copy = archive("lantern.cbz", await picture(1));
  const { coverUrl, small } = hitomiCover();
  images.set(small, await picture(1, { format: "webp", width: 100 }));
  answers.hitomi = () => [gallery("hitomi", "501", { coverUrl })];
  await run();
  const ref = {
    title: "The Lantern Keeper",
    source: "library",
    galleryId: copy,
    path: copy,
  };
  getDb()
    .update(schema.betterEditionFinds)
    .set({ ownedCopiesJson: JSON.stringify([ref]) })
    .run();
  assert.deepEqual(await evidence(), { "hitomi:501": [undefined] });
  dismissBetterEditionFinds([{ source: "hitomi", galleryId: "501" }]);

  await run();

  assert.deepEqual(await evidence(), {});
  const [dismissed] = await listBetterEditionFinds("dismissed");
  assert.deepEqual(dismissed.ownedCopies, [
    { ...ref, match: "cover", pageCount: 20 },
  ]);
});

test("a later search keeps what an earlier one saw when it cannot compare, and corrects it when the covers differ", async () => {
  const outside = path.join(otherLibraryRoot, "Other Series");
  fs.mkdirSync(outside);
  archive("lantern.cbz", await picture(1), {}, outside);
  const cover = nhentaiCover();
  images.set(cover, await picture(1, { format: "webp" }));
  answers.nhentai = () => [gallery("nhentai", "601", { coverUrl: cover })];
  await run({ scope: libraryScope([2]) });
  assert.deepEqual(await evidence(), { "nhentai:601": ["cover"] });

  // A search of the first library doesn't open the second one's archive.
  const copy = archive("lantern.cbz", await picture(2));
  invalidateDuplicateLibrary();
  answers.nhentai = () => {
    opened = [];
    return [gallery("nhentai", "601", { coverUrl: cover })];
  };
  await run({ scope: libraryScope([1]) });
  assert.deepEqual(opened, ["lantern.cbz"]);
  assert.deepEqual(
    await matches(),
    new Map([
      [outside, "cover"],
      [path.dirname(copy), "title"],
    ])
  );

  // A failed image says nothing; a cover that differs does.
  raiseFingerprintVersion();
  const gone = nhentaiCover();
  answers.nhentai = () => [gallery("nhentai", "601", { coverUrl: gone })];
  const again = { scope: libraryScope([2]), searchEverythingAgain: true };
  await run(again);
  assert.equal((await matches()).get(outside), "cover");
  answers.nhentai = () => [gallery("nhentai", "601", { coverUrl: undefined })];
  await run(again);
  assert.equal((await matches()).get(outside), "cover");
  answers.nhentai = () => [gallery("nhentai", "601", { coverUrl: gone })];
  images.set(gone, await picture(3, { format: "webp" }));
  await run(again);
  assert.equal((await matches()).get(outside), "title");
});

/**
 * A copy of 20 pages (pictures 100 to 119) under a cover of its own, and a
 * Hitomi gallery with another cover for each list of pictures.
 */
async function copyAndGalleries(
  galleries: Record<string, readonly number[]>
): Promise<Map<string, string[]>> {
  archive("lantern.cbz", await picture(1), {
    inside: await pictures(seeds(101, 19)),
  });
  const pages = new Map<string, string[]>();
  const results: DoujinSearchResult[] = [];
  for (const [galleryId, shown] of Object.entries(galleries)) {
    const cover = hitomiCover();
    images.set(cover.small, await picture(2, { format: "webp", width: 100 }));
    pages.set(galleryId, await listPages(galleryId, shown));
    results.push(
      gallery("hitomi", galleryId, {
        coverUrl: cover.coverUrl,
        pageCount: shown.length,
      })
    );
  }
  answers.hitomi = () => {
    // The library scan has read every archive by now.
    opened = [];
    archiveReads = [];
    return results;
  };
  return pages;
}

test("where the covers differ, inside pages say whether a find shows the same pictures", async () => {
  await copyAndGalleries({
    "501": seeds(100, 20),
    "502": seeds(200, 20),
    // Two of the six sampled pages are the same: too few to match, too many to differ.
    "503": [...seeds(100, 8), ...seeds(208, 12)],
  });

  const summary = await run();

  assert.deepEqual(await evidence(), {
    "hitomi:501": ["pages"],
    "hitomi:502": ["pages-different"],
    "hitomi:503": ["title"],
  });
  assert.equal(summary.newFinds, 3);
});

test("a matching cover settles it, and no page is asked for or read", async () => {
  const pages = await pictures(seeds(101, 19));
  archive("lantern.cbz", await picture(1), { inside: pages });
  const { coverUrl, small: cover } = hitomiCover();
  images.set(cover, await picture(1, { format: "webp", width: 100 }));
  await listPages("501", seeds(200, 20));
  answers.hitomi = () => {
    archiveReads = [];
    return [gallery("hitomi", "501", { coverUrl })];
  };

  await run();

  assert.deepEqual(await evidence(), { "hitomi:501": ["cover"] });
  assert.deepEqual(pagesAsked, []);
  assert.deepEqual(
    requested.map(({ url }) => url),
    [cover]
  );
  assert.deepEqual(timesRead([await picture(1), ...pages]), [
    1,
    ...pages.map(() => 0),
  ]);
});

test("a find whose cover cannot be read is told by its pages", async () => {
  archive("lantern.cbz", await picture(1), {
    inside: await pictures(seeds(101, 19)),
  });
  await listPages("501", seeds(100, 20));
  await listPages("502", seeds(100, 20));
  answers.hitomi = () => [
    gallery("hitomi", "501", { coverUrl: hitomiCover().coverUrl }),
    gallery("hitomi", "502", { coverUrl: undefined }),
  ];

  await run();

  assert.deepEqual(await evidence(), {
    "hitomi:501": ["pages"],
    "hitomi:502": ["pages"],
  });
});

test("a few pages more or fewer at either end don't make the same work look different", async () => {
  await copyAndGalleries({
    "501": [...seeds(300, 2), ...seeds(100, 20)],
    "502": [...seeds(100, 20), ...seeds(300, 2)],
    "503": seeds(102, 18),
    "504": seeds(100, 18),
    // As many pages as the copy: a credits page added, the last page dropped.
    "505": [300, ...seeds(100, 19)],
  });

  await run();

  assert.deepEqual(await evidence(), {
    "hitomi:501": ["pages"],
    "hitomi:502": ["pages"],
    "hitomi:503": ["pages"],
    "hitomi:504": ["pages"],
    "hitomi:505": ["pages"],
  });
});

test("nearly blank pages say nothing, and fewer than three others are too few to tell", async () => {
  const blank = await nearlyBlank(1);
  const inside = await pictures(seeds(101, 19));
  // Pages 2, 5, 8, 11, 14 and 17 are sampled, counted from 0; `inside` starts at 1.
  const withBlank = (...positions: number[]) =>
    inside.map((page, index) => (positions.includes(index + 1) ? blank : page));
  archive("a-four.cbz", await picture(1), { inside: withBlank(2, 5, 8, 11) });
  archive("b-three.cbz", await picture(1), { inside: withBlank(2, 5, 8) });
  const { coverUrl, small: cover } = hitomiCover();
  images.set(cover, await picture(2, { format: "webp", width: 100 }));
  const pages = await listPages("501", seeds(100, 20));
  // The gallery's are blank too, which is no match.
  for (const position of [2, 5, 8, 11])
    images.set(pages[position], await nearlyBlank(1));
  answers.hitomi = () => [gallery("hitomi", "501", { coverUrl })];

  await run();

  // The second archive's page 11 is missing from the gallery: two of three are found.
  assert.deepEqual(await evidence(), { "hitomi:501": ["title", "pages"] });
});

test("a Doujin Provider that lists no small pages is asked for none, and the archive's pages stay unread", async () => {
  saveEhentaiAccount({
    site: "e-hentai",
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  archive("lantern.cbz", await picture(1), {
    inside: await pictures(seeds(101, 19)),
  });
  const cover = `https://ehgt.org/w/01/${++nextCover}.webp`;
  images.set(cover, await picture(2, { format: "webp", width: 250 }));
  answers.ehentai = () => {
    opened = [];
    return [gallery("ehentai", "701-abcdef0123", { coverUrl: cover })];
  };

  await run();

  assert.deepEqual(await evidence(), { "ehentai:701-abcdef0123": ["title"] });
  assert.deepEqual(
    requested.map(({ url }) => url),
    [cover]
  );
  assert.deepEqual(opened, ["lantern.cbz"]);
});

test("only the cover and the sampled pages of an archive are read, once however many finds need them", async () => {
  await copyAndGalleries({ "501": seeds(100, 20), "502": seeds(200, 20) });

  await run();

  const pages = [await picture(1), ...(await pictures(seeds(101, 19)))];
  assert.deepEqual(
    timesRead(pages),
    pages.map((_, index) => ([0, 2, 5, 8, 11, 14, 17].includes(index) ? 1 : 0))
  );
});

/** Search the library again whatever was searched recently. Returns the images requested, the galleries whose pages were asked for and the archives opened meanwhile. */
async function searchAgain() {
  requested = [];
  pagesAsked = [];
  await run({ scope: libraryScope([1]), searchEverythingAgain: true });
  return {
    images: requested.map(({ url }) => url),
    pages: pagesAsked,
    archives: opened,
  };
}
/** Move a file or folder back to where a search looks for it. */
function putBack(from: string, to: string) {
  fs.renameSync(from, to);
  invalidateDuplicateLibrary();
}
const NOTHING = { images: [], pages: [], archives: [] };

test("searching everything again reads no unchanged archive, fetches no image again and says the same", async () => {
  const same = hitomiCover();
  images.set(same.small, await picture(1, { format: "webp", width: 100 }));
  await copyAndGalleries({
    "501": seeds(100, 20),
    "502": seeds(200, 20),
    "503": [...seeds(100, 8), ...seeds(208, 12)],
  });
  const others = answers.hitomi!;
  answers.hitomi = (query) => [
    ...others(query),
    gallery("hitomi", "504", { coverUrl: same.coverUrl }),
  ];
  const first = await searchAgain();
  assert.ok(first.images.length > 4 && first.archives.length > 0);
  const evidenceThen = await evidence();
  assert.deepEqual(evidenceThen, {
    "hitomi:501": ["pages"],
    "hitomi:502": ["pages-different"],
    "hitomi:503": ["title"],
    "hitomi:504": ["cover"],
  });
  // Without the finds, nothing an earlier search saw of them can stand in.
  getDb().delete(schema.betterEditionFinds).run();

  assert.deepEqual(await searchAgain(), NOTHING);

  assert.deepEqual(await evidence(), evidenceThen);
});

test("a changed archive is read again, and the gallery's images are not fetched again", async () => {
  await copyAndGalleries({ "501": seeds(100, 20) });
  const first = await searchAgain();
  assert.deepEqual(await evidence(), { "hitomi:501": ["pages"] });

  archive("lantern.cbz", await picture(1), {
    inside: await pictures(seeds(401, 19)),
  });
  invalidateDuplicateLibrary();
  const again = await searchAgain();

  assert.deepEqual([...new Set(again.archives)], ["lantern.cbz"]);
  // Its pages are looked for in more places than before, but nowhere twice.
  assert.ok(!again.images.some((url) => first.images.includes(url)));
  assert.deepEqual(await evidence(), { "hitomi:501": ["pages-different"] });
  assert.deepEqual(await searchAgain(), NOTHING);
});

test("only the pages of a known gallery that no search has looked at yet are fetched", async () => {
  const pages = await copyAndGalleries({ "501": seeds(100, 20) });
  const first = await searchAgain();
  // The same work in another archive, one page longer: other pages are sampled from it.
  archive("lantern-credits.cbz", await picture(1), {
    inside: await pictures([300, 301, ...seeds(101, 18)]),
  });
  invalidateDuplicateLibrary();

  const second = await searchAgain();

  assert.ok(second.images.length > 0);
  assert.ok(second.images.every((url) => pages.get("501")!.includes(url)));
  assert.deepEqual(
    second.images.filter((url) => first.images.includes(url)),
    []
  );
  assert.ok(!second.archives.includes("lantern.cbz"));
  assert.deepEqual(await evidence(), { "hitomi:501": ["pages", "pages"] });
});

test("an update that changes how fingerprints are made has every image compared afresh", async () => {
  await copyAndGalleries({ "501": seeds(100, 20) });
  const first = await searchAgain();

  raiseFingerprintVersion();
  const second = await searchAgain();

  assert.deepEqual(second.images.toSorted(), first.images.toSorted());
  assert.deepEqual(second.pages, first.pages);
  assert.deepEqual(second.archives, first.archives);
  assert.deepEqual(await searchAgain(), NOTHING);
});

test("an image kept without its size, as a version that didn't keep one left it, is compared afresh", async () => {
  await copyAndGalleries({ "501": seeds(100, 20) });
  const first = await searchAgain();
  for (const { id, fingerprintsJson } of getDb()
    .select()
    .from(schema.imageFingerprints)
    .all())
    getDb()
      .update(schema.imageFingerprints)
      .set({
        fingerprintsJson: fingerprintsJson.replace(/,"size":\{[^}]*\}/g, ""),
      })
      .where(eq(schema.imageFingerprints.id, id))
      .run();

  const second = await searchAgain();

  assert.deepEqual(second.images.toSorted(), first.images.toSorted());
  assert.deepEqual(await evidence(), { "hitomi:501": ["pages"] });
  assert.deepEqual(await searchAgain(), NOTHING);
});

test("an image that failed is tried again by the next search, and only that one", async () => {
  const pages = (await copyAndGalleries({ "501": seeds(200, 20) })).get("501")!;
  const third = images.get(pages[2])!;
  images.delete(pages[2]);
  await searchAgain();

  const failing = await searchAgain();
  // Once more after it failed.
  assert.deepEqual(failing, {
    images: [pages[2], pages[2]],
    pages: ["501"],
    archives: [],
  });

  images.set(pages[2], third);
  assert.deepEqual((await searchAgain()).images, [pages[2]]);
  assert.deepEqual(await searchAgain(), NOTHING);
});

test("an archive's cover that cannot be read is tried again by the next search", async () => {
  archive("lantern.cbz", Buffer.from("not an image"));
  const { coverUrl, small } = hitomiCover();
  images.set(small, await picture(1, { format: "webp", width: 100 }));
  await listPages("501", seeds(100, 20));
  answers.hitomi = () => {
    opened = [];
    return [gallery("hitomi", "501", { coverUrl })];
  };
  await searchAgain();

  assert.ok((await searchAgain()).archives.includes("lantern.cbz"));
});

test("a cancelled search keeps the fingerprints it made", async () => {
  const pages = (await copyAndGalleries({ "501": seeds(200, 20) })).get("501")!;
  const last = images.get(pages[17])!;
  const controller = new AbortController();
  images.set(pages[17], (signal) => {
    controller.abort();
    signal?.throwIfAborted();
    return new Response("busy", { status: 503 });
  });
  await assert.rejects(
    run({
      signal: controller.signal,
      checkCancelled: () => controller.signal.throwIfAborted(),
    })
  );
  images.set(pages[17], last);
  const before = new Set(requested.map(({ url }) => url));

  const next = await searchAgain();

  assert.ok(next.images.includes(pages[17]));
  // All but the requests that cancelling cut short.
  assert.ok(next.images.filter((url) => before.has(url)).length <= 4);
  assert.deepEqual(next.archives, []);
});

test("the daily maintenance forgets the images of a deleted archive, and keeps those of an unmounted library", async () => {
  await copyAndGalleries({ "501": seeds(100, 20) });
  await searchAgain();
  const aside = path.join(dataDir, `aside-${path.basename(libraryRoot)}`);

  // The library's folder is empty, as an unmounted share's mount point is.
  fs.renameSync(seriesDir, aside);
  await pruneBetterEditionSearch();
  putBack(aside, seriesDir);
  assert.deepEqual(await searchAgain(), NOTHING);

  const file = path.join(seriesDir, "lantern.cbz");
  archive("other.cbz", await picture(5), { title: "The Harbour Light" });
  fs.renameSync(file, aside);
  await pruneBetterEditionSearch();
  putBack(aside, file);
  const again = await searchAgain();
  assert.ok(again.archives.includes("lantern.cbz"));
  // The gallery is still known.
  assert.deepEqual([again.images, again.pages], [[], []]);
});

test("the daily maintenance forgets the images of a gallery that no search used for 90 days", async (t) => {
  await copyAndGalleries({ "501": seeds(100, 20) });
  const first = await searchAgain();
  const day = 86_400_000;
  const start = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: start });
  const maintainOnDay = async (days: number) => {
    t.mock.timers.setTime(start + days * day);
    await pruneBetterEditionSearch();
  };

  await maintainOnDay(80);
  assert.deepEqual(await searchAgain(), NOTHING);
  // 160 days after the images were fetched, and 80 after they were last used.
  await maintainOnDay(160);
  assert.deepEqual(await searchAgain(), NOTHING);

  await maintainOnDay(251);
  const again = await searchAgain();
  assert.deepEqual(again.images.toSorted(), first.images.toSorted());
  // An archive is kept for as long as it exists.
  assert.deepEqual(again.archives, []);
});

test("pages that cannot be fetched are tried twice and never make a find look different", async () => {
  const pages = await copyAndGalleries({ "501": seeds(200, 20) });
  for (const url of pages.get("501")!) images.delete(url);
  answers.hitomi = ((before) => (query: string) => [
    ...before(query),
    // Its page list fails as a whole.
    gallery("hitomi", "599", { coverUrl: undefined }),
  ])(answers.hitomi!);

  const summary = await run();

  assert.deepEqual(await evidence(), {
    "hitomi:501": ["title"],
    "hitomi:599": ["title"],
  });
  const third = pages.get("501")![2];
  assert.equal(requested.filter(({ url }) => url === third).length, 2);
  assert.equal(pagesAsked.filter((id) => id === "599").length, 2);
  assert.ok(
    summary.providers.every((provider) => provider.failed === undefined)
  );
});

test("galleries whose images failed are counted once each, and not where the images settled it or the Doujin Provider lists no pages", async () => {
  const pages = await copyAndGalleries({
    // Its cover differs and every page fails.
    "501": seeds(200, 20),
    // Its cover fails, but its pages match.
    "502": seeds(100, 20),
  });
  // A second copy, so that each gallery is compared twice.
  archive("second.cbz", await picture(1), {
    inside: await pictures(seeds(101, 19)),
  });
  for (const url of pages.get("501")!) images.delete(url);
  const covers = answers.hitomi!("");
  answers.hitomi = () => [
    covers[0],
    { ...covers[1], coverUrl: hitomiCover().coverUrl },
  ];
  saveEhentaiAccount({
    site: "e-hentai",
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  const differs = ehentaiCover();
  images.set(differs, await picture(2, { format: "webp" }));
  // E-Hentai lists no pages: a cover that differs is all there is to compare.
  answers.ehentai = () => [
    gallery("ehentai", "701-abcdef0123", { coverUrl: differs }),
    gallery("ehentai", "702-abcdef0123", { coverUrl: ehentaiCover() }),
    gallery("ehentai", "703-abcdef0123", { coverUrl: undefined }),
  ];

  const summary = await run();

  assert.equal(summary.newFinds, 5);
  // hitomi:501 and ehentai:702.
  assert.equal(summary.galleriesNotCompared, 2);
  assert.equal(hasWarnings(summary), false);
});

test("a gallery is counted when the copy's own images cannot be read, and a search that compared everything counts none", async () => {
  const { coverUrl, small } = hitomiCover();
  images.set(small, await picture(1, { format: "webp", width: 100 }));
  answers.hitomi = () => [gallery("hitomi", "501", { coverUrl })];
  const file = archive("lantern.cbz", Buffer.from("not an image"));
  assert.equal((await run()).galleriesNotCompared, 1);

  fs.rmSync(file);
  archive("readable.cbz", await picture(1));
  invalidateDuplicateLibrary();
  assert.equal((await run()).galleriesNotCompared, undefined);
});

test("a query none of whose images could be fetched keeps its finds and is sent again by the next search", async () => {
  archive("lantern.cbz", await picture(1));
  const covers = [nhentaiCover(), nhentaiCover()];
  for (const url of covers) images.set(url, outage);
  answers.nhentai = () =>
    covers.map((coverUrl, index) =>
      gallery("nhentai", `60${index}`, { coverUrl })
    );
  const scope = libraryScope([1]);

  const summary = await run({ scope });

  assert.deepEqual(await evidence(), {
    "nhentai:600": ["title"],
    "nhentai:601": ["title"],
  });
  // The query itself didn't fail.
  assert.ok(summary.providers.every((provider) => !provider.failed));
  assert.equal(hasWarnings(summary), false);

  // One image that arrives is enough to remember the copies.
  images.set(covers[0], await picture(1, { format: "webp" }));
  assert.equal((await run({ scope })).galleriesNotCompared, 1);
  assert.equal(queries.nhentai, 2);
  assert.deepEqual(await evidence(), {
    "nhentai:600": ["cover"],
    "nhentai:601": ["title"],
  });
  // Hitomi found nothing, so no image of its query could fail.
  assert.equal(queries.hitomi, 1);

  await run({ scope });
  assert.equal(queries.nhentai, 2);
});

test("an outage is not remembered as searched because earlier searches knew some of the images", async () => {
  archive("lantern.cbz", await picture(1));
  const known = await listCover(nhentaiCover(), 1);
  const added = nhentaiCover();
  images.set(added, outage);
  const covers = [known];
  answers.nhentai = () =>
    covers.map((coverUrl, index) =>
      gallery("nhentai", `60${index}`, { ...RETITLED, coverUrl })
    );
  await listPages("601", seeds(100, 20), nhentaiCover);
  const scope = libraryScope([1]);
  await run({ scope });
  getDb().delete(schema.betterEditionSearched).run();
  covers.push(added);
  requested = [];

  await run({ scope });

  assert.deepEqual(
    requested.map(({ url }) => url),
    [added, added]
  );
  queries.nhentai = 0;
  await run({ scope });
  assert.equal(queries.nhentai, 1);
});

test("an image that is gone for good is an answer, so it doesn't make a query repeat", async () => {
  archive("lantern.cbz", await picture(1));
  for (const [index, status] of [404, 410].entries()) {
    const coverUrl = nhentaiCover();
    images.set(coverUrl, () => new Response("gone", { status }));
    queries.nhentai = 0;
    answers.nhentai = () => [gallery("nhentai", `60${index}`, { coverUrl })];
    const scope = libraryScope([1]);
    await run({ scope, searchEverythingAgain: true });
    await run({ scope });
    assert.equal(queries.nhentai, 1, String(status));
  }
});

test("an image that is gone doesn't make a query repeat once the others are known", async () => {
  archive("lantern.cbz", await picture(1));
  const covers = [nhentaiCover(), nhentaiCover()];
  images.set(covers[0], await picture(1, { format: "webp" }));
  answers.nhentai = () =>
    covers.map((coverUrl, index) =>
      gallery("nhentai", `60${index}`, { coverUrl })
    );
  await run({ scope: libraryScope([1]) });
  // The memory of that search has lapsed, so the next one asks again.
  getDb().delete(schema.betterEditionSearched).run();
  const again = await searchAgain();
  assert.deepEqual(again.images, [covers[1], covers[1]]);
  queries.nhentai = 0;

  await run({ scope: libraryScope([1]) });

  assert.equal(queries.nhentai, 0);
});

test("a list of pages that arrives doesn't make up for images that don't", async () => {
  const pages = await copyAndGalleries({ "501": seeds(100, 20) });
  const [find] = answers.hitomi!("");
  const cover = hitomiCover();
  answers.hitomi = () => [{ ...find, coverUrl: cover.coverUrl }];
  for (const url of [cover.small, ...pages.get("501")!])
    images.set(url, outage);
  const scope = libraryScope([1]);

  await run({ scope });
  assert.deepEqual(pagesAsked, ["501"]);
  // Nor does the page list failing as well.
  smallPages.clear();
  await run({ scope });
  assert.equal(queries.hitomi, 2);

  await listPages("501", seeds(100, 20));
  await run({ scope });
  await run({ scope });
  assert.equal(queries.hitomi, 3);
  assert.deepEqual(await evidence(), { "hitomi:501": ["pages"] });
});

test("queries whose images all fail never stop a Doujin Provider", async () => {
  const artists = ["One", "Two", "Three", "Four"].map(
    (name) => `Artist ${name}`
  );
  for (const artist of artists)
    archive(`${artist}.cbz`, await picture(1), { artist });
  answers.nhentai = (query) => {
    const artist = artists.find((name) => query.includes(name))!;
    return [
      gallery("nhentai", `6${artists.indexOf(artist)}`, {
        artists: [artist],
        coverUrl: nhentaiCover(),
      }),
    ];
  };

  const summary = await run();

  const lane = summary.providers.find(({ source }) => source === "nhentai");
  assert.deepEqual(lane, {
    source: "nhentai",
    artistsSearched: 4,
    limitReached: [],
  });
  assert.equal(summary.galleriesNotCompared, 4);
});

test("images too large to compare are counted, but don't make a query repeat", async () => {
  archive("lantern.cbz", await picture(1));
  const tooManyPixels = nhentaiCover();
  const tooManyBytes = nhentaiCover();
  images.set(tooManyPixels, await hugeJpeg());
  images.set(
    tooManyBytes,
    () =>
      new Response("large", {
        headers: {
          "Content-Type": "image/webp",
          "Content-Length": String(21 * 1024 * 1024),
        },
      })
  );
  const scope = libraryScope([1]);
  for (const [index, coverUrl] of [tooManyPixels, tooManyBytes].entries()) {
    queries.nhentai = 0;
    answers.nhentai = () => [gallery("nhentai", `60${index}`, { coverUrl })];
    const again = { scope, searchEverythingAgain: true };
    assert.equal((await run(again)).galleriesNotCompared, 1);

    await run({ scope });
    assert.equal(queries.nhentai, 1);
  }
});

test("a later search keeps what the pages said when it cannot read them again, and corrects it when it can", async () => {
  await copyAndGalleries({ "501": seeds(100, 20), "502": seeds(200, 20) });
  await run();
  const seen = { "hitomi:501": ["pages"], "hitomi:502": ["pages-different"] };
  assert.deepEqual(await evidence(), seen);

  raiseFingerprintVersion();
  smallPages.clear();
  await run();
  assert.deepEqual(await evidence(), seen);

  await listPages("501", seeds(200, 20));
  await listPages("502", [...seeds(100, 8), ...seeds(208, 12)]);
  await run();
  assert.deepEqual(await evidence(), {
    "hitomi:501": ["pages-different"],
    "hitomi:502": ["title"],
  });
});

test("a matching cover stands when a later search cannot fetch it, whatever the pages say", async () => {
  archive("lantern.cbz", await picture(1), {
    inside: await pictures(seeds(101, 19)),
  });
  const seen = hitomiCover();
  images.set(seen.small, await picture(1, { format: "webp", width: 100 }));
  await listPages("501", seeds(200, 20));
  answers.hitomi = () => [
    gallery("hitomi", "501", { coverUrl: seen.coverUrl }),
  ];
  await run();
  assert.deepEqual(await evidence(), { "hitomi:501": ["cover"] });

  // The cover's new address doesn't answer, and the pages are others.
  raiseFingerprintVersion();
  answers.hitomi = () => [
    gallery("hitomi", "501", { coverUrl: hitomiCover().coverUrl }),
  ];
  await run();

  assert.deepEqual(pagesAsked, ["501"]);
  assert.deepEqual(await evidence(), { "hitomi:501": ["cover"] });
});

test("cancelling while pages are compared stops the requests, and the next search compares them", async () => {
  const pages = await copyAndGalleries({ "501": seeds(100, 20) });
  const urls = pages.get("501")!;
  const answersAgain = urls.map((url) => images.get(url)!);
  let underway = 0;
  let aborted = 0;
  // Never answers: only cancelling ends a request.
  for (const url of urls)
    images.set(
      url,
      (signal) =>
        new Promise<Response>((_resolve, reject) => {
          underway++;
          signal?.addEventListener("abort", () => {
            aborted++;
            reject(
              new DOMException("This operation was aborted", "AbortError")
            );
          });
        })
    );
  const controller = new AbortController();
  const scope = libraryScope([1]);
  const search = run({
    scope,
    signal: controller.signal,
    checkCancelled: () => {
      if (controller.signal.aborted) throw new Error("Cancelled");
    },
  });
  const outcome = assert.rejects(search, /^Error: Cancelled$/);
  await until(() => underway === 4, "four pages to be requested");
  controller.abort();
  await outcome;

  assert.equal(aborted, 4);
  assert.equal(underway, 4, "no other page was requested");
  assert.deepEqual(await evidence(), { "hitomi:501": ["title"] });

  for (const [index, url] of urls.entries())
    images.set(url, answersAgain[index]);
  await run({ scope });
  assert.deepEqual(await evidence(), { "hitomi:501": ["pages"] });
});

/** What a find, or an Owned Copy it names, says about its pages. */
const pagesText = ({
  pageSize,
  pageCount,
}: {
  pageSize?: { width: number; height: number };
  pageCount?: number | null;
}) =>
  `${pageSize ? `${pageSize.width}x${pageSize.height}` : "unknown"}, ${pageCount ?? "unknown"} pages`;
/** The same for each find: its own pages, then those of each Owned Copy it names. */
const sizes = async () =>
  Object.fromEntries(
    (await listBetterEditionFinds()).map((find) => [
      `${find.source}:${find.galleryId}`,
      [pagesText(find), ...find.ownedCopies.map(pagesText)],
    ])
  );
/** A page of the given size, in the picture of a seed. */
const pageOf = async (seed: number, width: number, height: number) =>
  sharp(await picture(seed))
    .resize({ width, height, fit: "fill" })
    .jpeg()
    .toBuffer();

test("a find with a matching cover states both page sizes and page counts, without asking for its pages", async () => {
  // Of the sampled pages 2, 5, 8, 11, 14 and 17, one is a spread, one small and one unreadable.
  const inside = await Promise.all(
    seeds(101, 19).map(async (seed, index) => {
      const position = index + 1;
      if (position === 5) return pageOf(seed, 640, 450);
      if (position === 8) return pageOf(seed, 100, 80);
      if (position === 11) return Buffer.from("not an image");
      // The other sampled pages; the ones nobody samples have another size.
      if ([2, 14, 17].includes(position)) return pageOf(seed, 320, 450);
      return pageOf(seed, 900, 1200);
    })
  );
  archive("lantern.cbz", await picture(1), { inside });
  const { coverUrl, small } = hitomiCover();
  images.set(small, await picture(1, { format: "webp", width: 100 }));
  answers.hitomi = () => [
    gallery("hitomi", "501", {
      coverUrl,
      pageCount: 19,
      pageSize: { width: 1280, height: 1810 },
    }),
  ];

  await run();

  assert.deepEqual(await evidence(), { "hitomi:501": ["cover"] });
  assert.deepEqual(await sizes(), {
    "hitomi:501": ["1280x1810, 19 pages", "320x450, 20 pages"],
  });
  assert.deepEqual(pagesAsked, []);
  assert.deepEqual(
    requested.map(({ url }) => url),
    [small]
  );
});

test("page sizes come from the pages already compared, each read once, and stay known when a later search can't read them", async () => {
  await copyAndGalleries({ "501": seeds(100, 20), "502": seeds(200, 20) });
  const answer = answers.hitomi!;
  const sized = (query: string) =>
    answer(query).map((result, index) => ({
      ...result,
      ...(index ? {} : { pageSize: { width: 1000, height: 1400 } }),
    }));
  answers.hitomi = sized;
  await run();

  const seen = {
    "hitomi:501": ["1000x1400, 20 pages", "360x509, 20 pages"],
    // Hitomi states no size for this one; its copy was measured all the same.
    "hitomi:502": ["unknown, 20 pages", "360x509, 20 pages"],
  };
  assert.deepEqual(await sizes(), seen);
  assert.deepEqual(
    timesRead(await pictures(seeds(101, 19))),
    seeds(1, 19).map((at) => ([2, 5, 8, 11, 14, 17].includes(at) ? 1 : 0))
  );

  // The archive now holds no readable page, and Hitomi states no size.
  archive("lantern.cbz", Buffer.from("not an image"));
  invalidateDuplicateLibrary();
  answers.hitomi = answer;
  await run();
  assert.deepEqual(await sizes(), seen);
});

test("no archive is opened to measure pages when the Doujin Provider states no page size, and page counts are still shown", async () => {
  archive("lantern.cbz", await picture(1));
  answers.nhentai = () => {
    opened = [];
    return [gallery("nhentai", "601", { coverUrl: undefined, pageCount: 19 })];
  };

  await run();

  assert.deepEqual(await sizes(), {
    "nhentai:601": ["unknown, 19 pages", "unknown, 20 pages"],
  });
  assert.deepEqual(opened, []);
});

test("a copy none of whose pages can be read has no page size, and its find is stored all the same", async () => {
  archive("lantern.cbz", await picture(1));
  answers.hitomi = () => [
    gallery("hitomi", "501", { pageSize: { width: 1280, height: 1810 } }),
  ];

  assert.equal((await run()).newFinds, 1);

  assert.deepEqual(await sizes(), {
    "hitomi:501": ["1280x1810, 20 pages", "unknown, 20 pages"],
  });
});

test("searching everything again opens no unchanged archive to measure its pages, and measures a changed one again", async () => {
  // One damaged page among the sampled ones doesn't have the others measured again.
  const inside = await pictures(seeds(101, 19));
  inside[4] = Buffer.from("not an image");
  archive("lantern.cbz", await picture(1), { inside });
  const { coverUrl, small } = hitomiCover();
  images.set(small, await picture(1, { format: "webp", width: 100 }));
  answers.hitomi = () => {
    opened = [];
    return [
      gallery("hitomi", "501", {
        coverUrl,
        pageSize: { width: 1280, height: 1810 },
      }),
    ];
  };
  const seen = {
    "hitomi:501": ["1280x1810, 20 pages", "360x509, 20 pages"],
  };
  assert.ok((await searchAgain()).archives.length > 0);
  assert.deepEqual(await sizes(), seen);
  // Without the find, its stored size cannot stand in.
  getDb().delete(schema.betterEditionFinds).run();

  assert.deepEqual(await searchAgain(), NOTHING);
  assert.deepEqual(await sizes(), seen);

  archive("lantern.cbz", await picture(1), {
    inside: await Promise.all(
      seeds(101, 19).map((seed) => pageOf(seed, 300, 400))
    ),
  });
  invalidateDuplicateLibrary();
  assert.ok((await searchAgain()).archives.includes("lantern.cbz"));
  assert.deepEqual(await evidence(), { "hitomi:501": ["cover"] });
  assert.deepEqual(await sizes(), {
    "hitomi:501": ["1280x1810, 20 pages", "300x400, 20 pages"],
  });
  assert.deepEqual(await searchAgain(), NOTHING);
});

test("a copy whose pages an earlier search compared is measured without opening its archive", async () => {
  await copyAndGalleries({ "501": seeds(100, 20) });
  await searchAgain();
  const compared = answers.hitomi!;
  const { coverUrl, small } = hitomiCover();
  images.set(small, await picture(1, { format: "webp", width: 100 }));
  answers.hitomi = (query) => [
    ...compared(query),
    gallery("hitomi", "502", {
      coverUrl,
      pageSize: { width: 1280, height: 1810 },
    }),
  ];

  assert.deepEqual((await searchAgain()).archives, []);

  assert.deepEqual((await sizes())["hitomi:502"], [
    "1280x1810, 20 pages",
    "360x509, 20 pages",
  ]);
});

/** A result whose title matches none of the copies here; only its images can make it a find. */
const RETITLED = { title: "Night Signals [Decensored]" };

/**
 * A copy of 20 pages (pictures 100 to 119) under cover picture 1, and Hitomi
 * galleries under another title: what each one's cover shows (null: it cannot
 * be fetched) and its small pages (null: they cannot be listed).
 */
async function retitledGalleries(
  galleries: Record<
    string,
    { cover?: number | null; pages: readonly number[] | null; count?: number }
  >
): Promise<{ covers: Map<string, string>; pages: Map<string, string[]> }> {
  archive("lantern.cbz", await picture(1), {
    inside: await pictures(seeds(101, 19)),
  });
  const covers = new Map<string, string>();
  const pages = new Map<string, string[]>();
  const results: DoujinSearchResult[] = [];
  for (const [id, { cover = 1, pages: shown, count }] of Object.entries(
    galleries
  )) {
    const { coverUrl, small } = hitomiCover();
    covers.set(id, small);
    if (cover !== null)
      images.set(small, await picture(cover, { format: "webp", width: 100 }));
    if (shown) pages.set(id, await listPages(id, shown));
    results.push(
      gallery("hitomi", id, {
        ...RETITLED,
        coverUrl,
        pageCount: count ?? shown?.length ?? 20,
      })
    );
  }
  answers.hitomi = () => {
    // The library scan has read every archive by now.
    opened = [];
    archiveReads = [];
    return results;
  };
  return { covers, pages };
}

test("a gallery under another title is a find when its cover and its pages are the copy's", async () => {
  const { pages } = await retitledGalleries({
    "501": { pages: seeds(100, 20) },
    "502": { pages: seeds(200, 20) },
    // Two of the six sampled pages: neither the same nor different.
    "503": { pages: [...seeds(100, 8), ...seeds(208, 12)] },
    "504": { pages: seeds(100, 20) },
    "505": { pages: null },
    "506": { cover: 2, pages: seeds(100, 20) },
    "507": { cover: null, pages: seeds(100, 20) },
  });
  // Pages that fail to load are no pages the source doesn't offer.
  for (const url of pages.get("504")!) images.delete(url);

  const summary = await run();
  assert.equal(summary.newFinds, 1);
  // Failed images kept these from being told: two lack pages, one its cover.
  assert.equal(summary.galleriesNotCompared, 3);

  assert.deepEqual(await evidence(), { "hitomi:501": ["pages"] });
  // Pages are only looked at once the covers match.
  assert.deepEqual([...new Set(pagesAsked)].toSorted(), [
    "501",
    "502",
    "503",
    "504",
    "505",
  ]);
});

test("page counts decide which galleries under another title are compared, and the others cost no image", async () => {
  const extra = seeds(300, 40);
  const { covers, pages } = await retitledGalleries({
    // At most 30% fewer or more pages than the copy.
    "501": { pages: seeds(100, 14) },
    "502": { pages: seeds(100, 13) },
    "503": { pages: [...seeds(100, 20), ...extra.slice(0, 8)] },
    // Much longer: the copy's pages may be anywhere.
    "504": { pages: [...extra, ...seeds(100, 20)] },
    "505": { pages: seeds(300, 60) },
    "506": { pages: null, count: 60 },
    "507": { cover: 2, pages: seeds(100, 60) },
  });
  const unknown = hitomiCover();
  answers.hitomi = ((before) => (query: string) => [
    ...before(query),
    gallery("hitomi", "508", {
      ...RETITLED,
      coverUrl: unknown.coverUrl,
      pageCount: undefined,
    }),
  ])(answers.hitomi!);

  await run();

  assert.deepEqual(await evidence(), {
    "hitomi:501": ["pages"],
    "hitomi:503": ["pages"],
    "hitomi:504": ["pages"],
  });
  const asked = new Set(requested.map(({ url }) => url));
  assert.ok(!asked.has(covers.get("502")!));
  assert.ok(!asked.has(unknown.small));
  assert.ok(!pagesAsked.includes("502"));
  assert.ok(!pages.get("502")!.some((url) => asked.has(url)));
});

test("in a much longer gallery the copy's pages are looked for among its first 120", async () => {
  const { pages } = await retitledGalleries({
    "501": { pages: [...seeds(300, 100), ...seeds(100, 20), ...seeds(400, 5)] },
    "502": { pages: [...seeds(300, 120), ...seeds(100, 20)] },
  });

  await run();

  assert.deepEqual(await evidence(), { "hitomi:501": ["pages"] });
  const asked = new Set(requested.map(({ url }) => url));
  assert.equal(pages.get("502")!.filter((url) => asked.has(url)).length, 120);
});

/** Have the stand-in network answer a cover's address with this picture. Returns the address. */
async function listCover(url: string, seed: number): Promise<string> {
  images.set(url, await picture(seed, { format: "webp", width: 250 }));
  return url;
}

test("under another title, E-Hentai galleries are found by cover and page count alone", async () => {
  saveEhentaiAccount({
    site: "e-hentai",
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  archive("lantern.cbz", await picture(1));
  const same = await listCover(ehentaiCover(), 1);
  const shorter = await listCover(ehentaiCover(), 1);
  const other = await listCover(ehentaiCover(), 2);
  // Without pages to look at, a much longer gallery can't be confirmed.
  const longer = await listCover(ehentaiCover(), 1);
  const slightlyLonger = await listCover(ehentaiCover(), 1);
  const results = [
    gallery("ehentai", "701-abcdef0123", { ...RETITLED, coverUrl: same }),
    gallery("ehentai", "702-abcdef0123", {
      ...RETITLED,
      coverUrl: shorter,
      pageCount: 14,
    }),
    gallery("ehentai", "703-abcdef0123", { ...RETITLED, coverUrl: other }),
    gallery("ehentai", "704-abcdef0123", {
      ...RETITLED,
      coverUrl: longer,
      pageCount: 27,
    }),
    gallery("ehentai", "705-abcdef0123", {
      ...RETITLED,
      coverUrl: slightlyLonger,
      pageCount: 26,
    }),
  ];
  answers.ehentai = () => results;

  await run();

  assert.deepEqual(await evidence(), {
    "ehentai:701-abcdef0123": ["cover"],
    "ehentai:702-abcdef0123": ["cover"],
    "ehentai:705-abcdef0123": ["cover"],
  });
  // Page counts are compared as for any find; E-Hentai states no page size.
  assert.deepEqual(await sizes(), {
    "ehentai:701-abcdef0123": ["unknown, 20 pages", "unknown, 20 pages"],
    "ehentai:702-abcdef0123": ["unknown, 14 pages", "unknown, 20 pages"],
    "ehentai:705-abcdef0123": ["unknown, 26 pages", "unknown, 20 pages"],
  });
  assert.deepEqual(
    requested.map(({ url }) => url).toSorted(),
    [same, shorter, other, slightlyLonger].toSorted()
  );
});

test("nHentai galleries are told by their cover and pages as Hitomi's are, whether or not the title matches", async () => {
  archive("lantern.cbz", await picture(1), {
    inside: await pictures(seeds(101, 19)),
  });
  const same = seeds(100, 20);
  const other = seeds(200, 20);
  const galleries: Record<
    string,
    { cover: number; pages: number[] | null; retitled?: true }
  > = {
    "601": { cover: 1, pages: null },
    "602": { cover: 2, pages: same },
    "603": { cover: 2, pages: other },
    "604": { cover: 2, pages: null },
    "605": { cover: 1, pages: same, retitled: true },
    "606": { cover: 1, pages: other, retitled: true },
    "607": { cover: 1, pages: null, retitled: true },
    "608": { cover: 2, pages: same, retitled: true },
    // Much longer, with the copy's pages at its end.
    "609": { cover: 1, pages: [...seeds(300, 40), ...same], retitled: true },
  };
  const results: DoujinSearchResult[] = [];
  for (const [id, { cover, pages, retitled }] of Object.entries(galleries)) {
    if (pages) await listPages(id, pages, nhentaiCover);
    results.push(
      gallery("nhentai", id, {
        ...(retitled ? RETITLED : {}),
        coverUrl: await listCover(nhentaiCover(), cover),
        pageCount: pages?.length ?? 20,
      })
    );
  }
  answers.nhentai = () => results;

  const summary = await run();

  assert.deepEqual(await evidence(), {
    "nhentai:601": ["cover"],
    "nhentai:602": ["pages"],
    "nhentai:603": ["pages-different"],
    "nhentai:604": ["title"],
    "nhentai:605": ["pages"],
    "nhentai:609": ["pages"],
  });
  // Details cost a request each: none where the cover alone settles it.
  assert.deepEqual([...new Set(pagesAsked)].toSorted(), [
    "602",
    "603",
    "604",
    "605",
    "606",
    "607",
    "609",
  ]);
  // Pages that could not be listed, which is not the same as none offered.
  assert.equal(summary.galleriesNotCompared, 2);
});

test("an nHentai find keeps both page sizes when a later search reuses its fingerprints, also under another Kavita address or for a replaced archive", async () => {
  const inside = await pictures(seeds(101, 19));
  archive("lantern.cbz", await picture(1), { inside });
  await listPages("601", seeds(100, 20), nhentaiCover);
  smallPages.set(
    "601",
    smallPages
      .get("601")!
      .map(({ url }) => ({ url, pageSize: { width: 1280, height: 1810 } }))
  );
  const coverUrl = await listCover(nhentaiCover(), 1);
  answers.nhentai = () => {
    opened = [];
    return [gallery("nhentai", "601", { ...RETITLED, coverUrl })];
  };
  await searchAgain();
  const seen = { "nhentai:601": ["1280x1810, 20 pages", "360x509, 20 pages"] };
  assert.deepEqual(await sizes(), seen);

  // Finds are kept by Kavita address, fingerprints are not.
  setKavitaConnection({ baseUrl: "https://moved.example", apiKey: "secret" });
  assert.deepEqual(await searchAgain(), NOTHING);
  assert.deepEqual(await sizes(), seen);

  archive("lantern.cbz", await picture(1), {
    inside: await Promise.all(
      seeds(101, 19).map((seed) => pageOf(seed, 300, 424))
    ),
  });
  invalidateDuplicateLibrary();
  const again = await searchAgain();
  assert.deepEqual([again.images, again.pages], [[], []]);
  assert.deepEqual(await sizes(), {
    "nhentai:601": ["1280x1810, 20 pages", "300x424, 20 pages"],
  });
});

test("a Doujin Provider whose thresholds were not tested needs a matching title, and no other cover is asked for", async (t) => {
  await retitledGalleries({ "501": { pages: seeds(100, 20) } });
  const { capabilities } = doujinProviderDescriptors.hitomi;
  t.mock.property(doujinProviderDescriptors.hitomi, "capabilities", {
    ...capabilities,
    foundByCover: false,
  });

  assert.equal((await run()).newFinds, 0);
  assert.deepEqual(requested, []);
});

test("a gallery under another title needs the copy's artist and language, a label that marks it uncensored, and a cover that shows something", async () => {
  archive("lantern.cbz", await picture(1), {
    inside: await pictures(seeds(101, 19)),
  });
  archive("blank.cbz", await nearlyBlank(1), {
    title: "The Harbour Light",
    artist: "Artist Two",
    inside: await pictures(seeds(101, 19)),
  });
  const patches: Partial<DoujinSearchResult>[] = [
    { artists: ["Somebody Else"] },
    { language: "japanese" },
    { title: "Night Signals" },
    { artists: ["Artist Two"] },
    // The language isn't stated: nothing says it differs.
    { language: undefined },
  ];
  const results: DoujinSearchResult[] = [];
  for (const [index, patch] of patches.entries()) {
    const { coverUrl, small } = hitomiCover();
    const blank = patch.artists?.[0] === "Artist Two";
    images.set(
      small,
      blank
        ? await nearlyBlank(1)
        : await picture(1, { format: "webp", width: 100 })
    );
    await listPages(`50${index}`, seeds(100, 20));
    results.push(
      gallery("hitomi", `50${index}`, { ...RETITLED, coverUrl, ...patch })
    );
  }
  answers.hitomi = () => results;

  await run();

  assert.deepEqual(await evidence(), { "hitomi:504": ["pages"] });
  assert.deepEqual(pagesAsked, ["504"]);
});

test("a work already owned uncensored under another title is no find, whichever library holds it and however the title matches", async () => {
  await retitledGalleries({
    "501": { pages: seeds(100, 20) },
    "502": { pages: seeds(100, 20) },
    // The same title and cover as the uncensored copy's, but other pages.
    "503": { cover: 2, pages: seeds(500, 20) },
  });
  answers.hitomi = (
    (before) => (query: string) =>
      before(query).map((result) =>
        result.galleryId === "501"
          ? result
          : { ...result, title: "The Lantern Keeper [Decensored]" }
      )
  )(answers.hitomi!);
  const outside = path.join(otherLibraryRoot, "Other Series");
  fs.mkdirSync(outside);
  const inside = await pictures(seeds(101, 19));
  archive(
    "owned.cbz",
    await picture(1),
    { title: "Evening Broadcast [Uncensored]", inside },
    outside
  );
  archive(
    "owned-too.cbz",
    await picture(2),
    { title: "Morning Broadcast [Uncensored]", inside },
    outside
  );

  await run();

  assert.deepEqual(await evidence(), { "hitomi:503": ["pages-different"] });
});

const dismissed = async () =>
  (await listBetterEditionFinds("dismissed")).map((find) => find.galleryId);

test("a stored find leaves both lists once a search sees its work owned uncensored under another title, and comes back with its dismissal when that copy is gone", async () => {
  await retitledGalleries({
    "501": { pages: seeds(100, 20) },
    "502": { pages: seeds(100, 20) },
  });
  answers.nhentai = () => [gallery("nhentai", "901")];
  await run();
  dismissBetterEditionFinds([{ source: "hitomi", galleryId: "502" }]);
  const waiting = { "hitomi:501": ["pages"], "nhentai:901": ["title"] };
  assert.deepEqual(await evidence(), waiting);
  assert.deepEqual(await dismissed(), ["502"]);

  const owned = archive("owned.cbz", await picture(1), {
    title: "Evening Broadcast [Uncensored]",
    inside: await pictures(seeds(101, 19)),
  });
  invalidateDuplicateLibrary();
  await run();
  assert.deepEqual(await evidence(), { "nhentai:901": ["title"] });
  assert.deepEqual(await dismissed(), []);
  await pruneBetterEditionSearch();

  // A search that can't compare the copies says nothing new.
  raiseFingerprintVersion();
  const readable = images;
  images = new Map();
  await run();
  images = readable;
  assert.deepEqual(await evidence(), { "nhentai:901": ["title"] });

  // Its row still hides the copy's other finds while it is downloading.
  const download = getDb()
    .insert(schema.downloadQueue)
    .values({ source: "hitomi", galleryId: "501", status: "queued" })
    .returning()
    .get();
  assert.deepEqual(await evidence(), {});
  getDb()
    .delete(schema.downloadQueue)
    .where(eq(schema.downloadQueue.id, download.id))
    .run();

  fs.rmSync(owned);
  assert.deepEqual(await evidence(), waiting);
  assert.deepEqual(await dismissed(), ["502"]);
});

test("a find hidden by an uncensored copy is listed again once that copy turns out to be another work", async () => {
  await retitledGalleries({ "501": { pages: seeds(100, 20) } });
  const owned = {
    title: "Evening Broadcast [Uncensored]",
    inside: await pictures(seeds(101, 19)),
  };
  await run();
  archive("owned.cbz", await picture(1), owned);
  invalidateDuplicateLibrary();
  await run();
  assert.deepEqual(await evidence(), {});

  archive("owned.cbz", await picture(3), owned);
  invalidateDuplicateLibrary();
  await run();
  assert.deepEqual(await evidence(), { "hitomi:501": ["pages"] });
});

test("a work owned in a much longer uncensored release is no find once the gallery's pages are seen in it, and a cover alone hides nothing", async () => {
  await retitledGalleries({
    "501": { pages: seeds(100, 20) },
    "502": { pages: seeds(100, 20) },
  });
  const [retitled, titled] = answers.hitomi!("");
  answers.hitomi = () => {
    opened = [];
    return [retitled, { ...titled, title: "The Lantern Keeper [Decensored]" }];
  };
  saveEhentaiAccount({
    site: "e-hentai",
    session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
    expectedRevision: getAccountRevision(),
  });
  const coverUrl = await listCover(ehentaiCover(), 1);
  answers.ehentai = () => [
    gallery("ehentai", "701-abcdef0123", { ...RETITLED, coverUrl }),
  ];
  // 35 pages: extra ones before and after the work's.
  const release = async (work: readonly number[]) => {
    archive("release.cbz", await picture(1), {
      title: "Evening Broadcast [Uncensored]",
      inside: await pictures([...seeds(300, 8), ...work, ...seeds(400, 7)]),
    });
    invalidateDuplicateLibrary();
  };
  // E-Hentai offers no pages that could confirm it.
  const others = { "ehentai:701-abcdef0123": ["cover"] };

  await release(seeds(500, 19));
  await searchAgain();
  assert.deepEqual(await evidence(), {
    ...others,
    "hitomi:501": ["pages"],
    "hitomi:502": ["cover"],
  });

  await release(seeds(101, 19));
  await searchAgain();
  assert.deepEqual(await evidence(), others);
  assert.deepEqual(await searchAgain(), NOTHING);
  assert.deepEqual(await evidence(), others);
});

test("an uncensored copy whose images can't be compared, or differ, hides no find, and its archive is only opened when there is one", async () => {
  await retitledGalleries({
    "501": { pages: seeds(100, 20) },
  });
  archive("broken.cbz", Buffer.from("not an image"), {
    title: "Evening Broadcast [Uncensored]",
  });
  archive("different.cbz", await picture(3), {
    title: "Morning Broadcast [Uncensored]",
  });
  archive("other-artist.cbz", await picture(1), {
    title: "Late Broadcast [Uncensored]",
    artist: "Somebody Else",
  });

  await run();

  assert.deepEqual(await evidence(), { "hitomi:501": ["pages"] });
  assert.deepEqual([...new Set(opened)].toSorted(), [
    "broken.cbz",
    "different.cbz",
    "lantern.cbz",
  ]);

  const { coverUrl, small } = hitomiCover();
  images.set(small, await picture(4, { format: "webp", width: 100 }));
  answers.hitomi = () => {
    opened = [];
    return [gallery("hitomi", "502", { ...RETITLED, coverUrl })];
  };
  raiseFingerprintVersion();
  await run();
  assert.deepEqual(opened, ["lantern.cbz"]);
});

test("a gallery whose title says it is owned uncensored, or that is itself owned, is no find by its cover", async () => {
  const { covers } = await retitledGalleries({
    "501": { pages: seeds(100, 20) },
    "502": { pages: seeds(100, 20) },
  });
  answers.hitomi = (
    (before) => (query: string) =>
      before(query).map((result) =>
        result.galleryId === "501"
          ? result
          : { ...result, title: "Quiet Orbit [Decensored]" }
      )
  )(answers.hitomi!);
  archive("signals.cbz", await picture(3), {
    title: "Night Signals [Uncensored]",
  });
  getDb()
    .insert(schema.ownedGalleries)
    .values({ source: "hitomi", galleryId: "502" })
    .run();
  closeDb();
  invalidateDuplicateLibrary();

  assert.equal((await run()).newFinds, 0);

  // Nothing had to be compared to tell.
  assert.ok(!requested.some(({ url }) => [...covers.values()].includes(url)));
});

test("a find by cover names only copies in the libraries searched, and keeps what earlier searches found", async () => {
  await retitledGalleries({ "501": { pages: seeds(100, 20) } });
  const outside = path.join(otherLibraryRoot, "Other Series");
  fs.mkdirSync(outside);
  archive(
    "harbour.cbz",
    await picture(1),
    {
      title: "The Harbour Light",
      inside: await pictures(seeds(101, 19)),
    },
    outside
  );

  await run({ scope: libraryScope([1]) });
  assert.deepEqual(await matches(), new Map([[seriesDir, "pages"]]));

  await run({ scope: libraryScope([2]) });
  const both = new Map([
    [outside, "pages"],
    [seriesDir, "pages"],
  ]);
  assert.deepEqual(await matches(), both);

  await run({ scope: libraryScope([1]), searchEverythingAgain: true });
  assert.deepEqual(await matches(), both);
});

test("a find made by its cover hides the one made by its title in every Download Phase but those that may end without it", async () => {
  await retitledGalleries({ "501": { pages: seeds(100, 20) } });
  answers.nhentai = () => [gallery("nhentai", "901")];
  await run();
  const both = await evidence();
  assert.deepEqual(both, { "hitomi:501": ["pages"], "nhentai:901": ["title"] });

  getDb()
    .insert(schema.downloadQueue)
    .values({ source: "hitomi", galleryId: "501", status: "queued" })
    .run();
  const none = { errorCode: null, retryAt: null, progressTotal: 1 };
  for (const stored of [
    { ...none, status: "queued" },
    { ...none, status: "downloading" },
    { ...none, status: "paused" },
    { ...none, status: "failed" },
    { ...none, status: "failed", errorCode: "cancelled" },
    { ...none, status: "failed", retryAt: "2026-12-02T00:05:00.000Z" },
    { ...none, status: "completed" },
  ] as const) {
    getDb().update(schema.downloadQueue).set(stored).run();
    const phase = downloadState({ ...stored, retryCount: 0 }).type;
    const listed = Object.keys(await evidence());
    // The web refreshes the lists by the same rule.
    assert.equal(
      !listed.includes("nhentai:901"),
      takesCareOfCopy(phase),
      phase
    );
  }
});

test("a copy found by its cover stays named while a later search can't compare it, and goes once its pages differ", async () => {
  await retitledGalleries({ "501": { pages: seeds(100, 20) } });
  const byTitle = path.join(seriesDir, "By title");
  fs.mkdirSync(byTitle);
  archive(
    "signals.cbz",
    await picture(2),
    { title: "Night Signals", inside: await pictures(seeds(201, 19)) },
    byTitle
  );
  const found = new Map([
    [byTitle, "pages-different"],
    [seriesDir, "pages"],
  ]);
  const scope = { scope: libraryScope([1]), searchEverythingAgain: true };
  await run(scope);
  assert.deepEqual(await matches(), found);

  // Neither its cover nor, the next time, its pages can be fetched.
  const [result] = answers.hitomi!("");
  const gone = hitomiCover();
  answers.hitomi = () => [{ ...result, coverUrl: gone.coverUrl }];
  raiseFingerprintVersion();
  await run(scope);
  assert.deepEqual(await matches(), found);
  images.set(gone.small, await picture(1, { format: "webp", width: 100 }));
  smallPages.clear();
  raiseFingerprintVersion();
  await run(scope);
  assert.deepEqual(await matches(), found);

  await listPages("501", seeds(300, 20));
  raiseFingerprintVersion();
  await run(scope);
  assert.deepEqual(await matches(), new Map([[byTitle, "pages-different"]]));
});

test("cancelling before a gallery under another title was fully compared stores no find, and the next search finds it", async () => {
  await retitledGalleries({ "501": { pages: seeds(100, 20) } });
  // An uncensored copy that isn't the same work still has to be ruled out.
  archive("broadcast.cbz", await picture(3), {
    title: "Evening Broadcast [Uncensored]",
  });
  const controller = new AbortController();
  const scope = libraryScope([1]);
  const instrumented = fs.promises.open;
  let searching = false;
  const before = answers.hitomi!;
  answers.hitomi = (query) => {
    searching = true;
    return before(query);
  };
  fs.promises.open = ((...args: Parameters<typeof originalOpen>) => {
    if (searching && String(args[0]).endsWith("broadcast.cbz"))
      controller.abort();
    return instrumented(...args);
  }) as typeof originalOpen;

  await assert.rejects(
    run({
      scope,
      signal: controller.signal,
      checkCancelled: () => {
        if (controller.signal.aborted) throw new Error("Cancelled");
      },
    }),
    /^Error: Cancelled$/
  );
  assert.deepEqual(await evidence(), {});

  await run({ scope });
  assert.deepEqual(await evidence(), { "hitomi:501": ["pages"] });
});

test("a gallery compared with several copies and an uncensored one is fetched once, and not at all by the next search", async () => {
  const { covers, pages } = await retitledGalleries({
    "501": { pages: seeds(100, 20) },
  });
  const inside = await pictures(seeds(101, 19));
  archive("second.cbz", await picture(1), {
    title: "The Harbour Light",
    inside,
  });
  archive("broadcast.cbz", await picture(1), {
    title: "Evening Broadcast [Uncensored]",
    inside: await pictures(seeds(200, 19)),
  });

  await run();

  assert.deepEqual(await evidence(), { "hitomi:501": ["pages", "pages"] });
  const asked = requested.map(({ url }) => url);
  assert.equal(new Set(asked).size, asked.length);
  assert.ok(asked.includes(covers.get("501")!));
  assert.ok(asked.some((url) => pages.get("501")!.includes(url)));
  assert.deepEqual(pagesAsked, ["501"]);

  requested = [];
  await run();
  assert.deepEqual(await evidence(), { "hitomi:501": ["pages", "pages"] });
  assert.deepEqual(requested, []);
  assert.deepEqual(opened, []);
});

test("a find under another title states page sizes and page counts too", async () => {
  await retitledGalleries({
    "501": { pages: seeds(100, 19) },
    "502": { cover: 2, pages: seeds(200, 20) },
  });
  const answer = answers.hitomi!;
  answers.hitomi = (query) =>
    answer(query).map((result) => ({
      ...result,
      pageSize: { width: 1280, height: 1810 },
    }));

  await run();

  assert.deepEqual(await evidence(), { "hitomi:501": ["pages"] });
  assert.deepEqual(await sizes(), {
    "hitomi:501": ["1280x1810, 19 pages", "360x509, 20 pages"],
  });
});

test("a result whose cover is not the copy's has none of the copy's pages read to measure it", async () => {
  await retitledGalleries({ "501": { cover: 2, pages: null } });
  const answer = answers.hitomi!;
  answers.hitomi = (query) =>
    answer(query).map((result) => ({
      ...result,
      pageSize: { width: 1280, height: 1810 },
    }));

  await run();

  assert.deepEqual(await sizes(), {});
  assert.ok(
    timesRead(await pictures(seeds(101, 19))).every((times) => times === 0)
  );
});
