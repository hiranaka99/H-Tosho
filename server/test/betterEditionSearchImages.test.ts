/**
 * Comparing covers in a Better Edition Search: real searches over real
 * archives with generated pictures, stand-in Doujin Providers and a stand-in
 * network that answers the image requests.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import sharp from "sharp";
import type { DoujinSource } from "../src/contracts/doujin.js";
import type { DoujinSearchResult } from "../src/downloader/types.js";
import { picture } from "./helpers/pictures.js";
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
const { doujinProviders } = await import("../src/downloader/providers.js");
const { saveEhentaiAccount, getAccountRevision, removeEhentaiAccount } =
  await import("../src/services/ehentaiAccount.js");
const { coverCacheSettled } = await import("../src/downloader/coverFetch.js");
const { buildZip } = await import("../src/downloader/zip.js");
initDb();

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
/** The archives opened since the test asked, by file name. */
let opened: string[];
let nextCover = 0;

/** An archive in the searched series whose first page is `cover`. */
function archive(
  name: string,
  cover: Buffer,
  { title = "The Lantern Keeper", artist = "Sample Artist" } = {},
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
      ...Array.from({ length: 20 }, (_, index) => ({
        name: `${String(index + 1).padStart(3, "0")}.jpg`,
        data: index ? Buffer.from("page") : cover,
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
const nhentaiCover = () =>
  `https://t1.nhentai.net/galleries/${++nextCover}/thumb.webp`;

const run = (
  options: Partial<Parameters<typeof runBetterEditionSearch>[0]> = {}
) =>
  runBetterEditionSearch({
    scope: seriesScope(SERIES_ID),
    log: () => {},
    ...options,
  });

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
    schema.ownedGalleries,
    schema.galleryTags,
    schema.keyValueStore,
    schema.betterEditionFinds,
    schema.betterEditionSearched,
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
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        { id: 1, name: "Doujinshi", type: 0, folders: [libraryRoot] },
        { id: 2, name: "Others", type: 0, folders: [otherLibraryRoot] },
      ]);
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
    if (file.endsWith(".cbz")) opened.push(path.basename(file));
    return originalOpen(...args);
  }) as typeof originalOpen;
  for (const source of ["hitomi", "nhentai", "ehentai"] as const)
    doujinProviders[source] = {
      ...originalProviders[source],
      async getGallery() {
        throw new Error("Comparing covers asks for no gallery");
      },
      async searchPage(query) {
        queries[source]++;
        const items = answers[source]?.(query) ?? [];
        return { items, total: items.length };
      },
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
  assert.deepEqual(opened.toSorted(), ["a-other.cbz", "b-same.cbz"]);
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
  archive("harbour.cbz", await picture(2), { title: "The Harbour Light" });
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
  answers.nhentai = () => {
    opened = [];
    return [
      gallery("nhentai", "601", { coverUrl: flaky }),
      gallery("nhentai", "602", {
        title: "The Harbour Light [Uncensored]",
        coverUrl: missing,
      }),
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

test("an image too large to decode safely is not compared", async () => {
  const huge = await sharp({
    create: { width: 11_000, height: 11_000, channels: 3, background: "white" },
  })
    .png({ compressionLevel: 1 })
    .toBuffer();
  const plain = await sharp(huge).resize({ width: 100 }).webp().toBuffer();
  archive("huge.cbz", huge);
  archive("plain.cbz", plain);
  const { coverUrl, small } = hitomiCover();
  images.set(small, plain);
  answers.hitomi = () => [gallery("hitomi", "501", { coverUrl })];

  await run();

  assert.deepEqual(await evidence(), { "hitomi:501": ["title", "cover"] });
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
  answers.nhentai = () =>
    Array.from({ length: 12 }, (_, index) => {
      const coverUrl = nhentaiCover();
      images.set(coverUrl, async () => {
        most = Math.max(most, ++underway);
        await new Promise((resolve) => setTimeout(resolve, 5));
        underway--;
        return new Response(bytes, {
          headers: { "Content-Type": "image/webp" },
        });
      });
      return gallery("nhentai", `6${index}`, { coverUrl });
    });

  await run();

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
  assert.deepEqual(dismissed.ownedCopies, [{ ...ref, match: "cover" }]);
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
  const gone = nhentaiCover();
  answers.nhentai = () => [gallery("nhentai", "601", { coverUrl: gone })];
  const again = { scope: libraryScope([2]), searchEverythingAgain: true };
  await run(again);
  assert.equal((await matches()).get(outside), "cover");
  images.set(gone, await picture(3, { format: "webp" }));
  await run(again);
  assert.equal((await matches()).get(outside), "title");
});
