import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { eq, sql } from "drizzle-orm";
import Database from "better-sqlite3";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-duplicates-"));
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, initDb, getDb, schema } = await import("../src/db/index.js");
const {
  duplicateReasons,
  recordGalleryIdentity,
  prepareDuplicateCheck,
  findDuplicateReports,
  findBetterEditions,
  noteDownloadedArchive,
  withDuplicateChecker,
  invalidateDuplicateLibrary,
  invalidateDuplicateArchive,
  invalidateDuplicateFolder,
  resolveDuplicateGallery,
  rememberDuplicateLibraryRoots,
  lookupLibraryMatches,
  scanLibraryArchives,
  closestOwnedCopy,
  findOwnedWorkKeys,
  isOwnedWork,
} = await import("../src/services/galleryDuplicates.js");
const {
  getDownloaderSettings,
  setDownloaderSettings,
  setDoujinFeatures,
  setKavitaConnection,
  DEFAULT_DOWNLOADER,
} = await import("../src/services/settings.js");
const { getAccountRevision, saveEhentaiAccount } =
  await import("../src/services/ehentaiAccount.js");
const { resetEhentaiGate } = await import("../src/downloader/ehentaiGate.js");
const { clearEhentaiGdataCache } = await import("../src/downloader/ehentai.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { DownloadQueue, downloadQueue } =
  await import("../src/downloader/engine.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { createProtectedMerge } = await import("../src/merge/index.js");
const { recordGalleryTags } =
  await import("../src/services/recommendations.js");
import type { GalleryIdentity } from "../src/services/galleryDuplicates.js";
import type { DoujinGallery } from "../src/downloader/types.js";
import type { KavitaSeriesMetadataDto } from "../src/kavita/types.js";
import { readJson } from "./helpers/json.js";
import { kavitaLibrary, kavitaSeries } from "./helpers/kavita.js";
import { stubEhentaiTransport } from "./helpers/ehentaiTransport.js";
import { until } from "./helpers/waiting.js";
import { mergeCbzFiles, readComicInfoAndImageCount } from "../src/lib/cbz.js";
initDb();
const originalProviders = { ...doujinProviders };
const originalEnqueue = downloadQueue.enqueue;
const originalJobEnqueue = jobQueue.enqueue;
let queued = 0;
let folder = "";
const gallery = (
  source: "hitomi" | "nhentai",
  galleryId = "1",
  patch: Partial<DoujinGallery> = {}
): DoujinGallery => ({
  source,
  galleryId,
  title: "The Lantern Keeper",
  artists: ["Sample Artist"],
  language: "English",
  tags: [],
  pages: ["https://fixture.invalid/1.jpg", "https://fixture.invalid/2.jpg"],
  ...patch,
});
beforeEach(() => {
  for (const table of [
    schema.downloadQueue,
    schema.ownedGalleries,
    schema.galleryTags,
    schema.keyValueStore,
  ])
    getDb().delete(table).run();
  // Reopening drops in-memory duplicate state, as a restart would.
  closeDb();
  folder = fs.mkdtempSync(path.join(dataDir, "output-"));
  queued = 0;
  setKavitaConnection({ baseUrl: "", apiKey: "" });
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: folder });
  doujinProviders.hitomi = {
    ...originalProviders.hitomi,
    getGallery: async (id) => gallery("hitomi", id),
  };
  doujinProviders.nhentai = {
    ...originalProviders.nhentai,
    getGallery: async (id) => gallery("nhentai", id),
  };
  downloadQueue.enqueue = ((source, galleryId, title, outputFormat) => {
    queued++;
    return Number(
      getDb()
        .insert(schema.downloadQueue)
        .values({
          source,
          galleryId,
          title,
          outputFormat: outputFormat ?? "cbz",
          status: "queued",
        })
        .run().lastInsertRowid
    );
  }) as typeof downloadQueue.enqueue;
  jobQueue.enqueue = (() => ++queued) as typeof jobQueue.enqueue;
  invalidateDuplicateLibrary();
});
afterEach(() => {
  Object.assign(doujinProviders, originalProviders);
  downloadQueue.enqueue = originalEnqueue;
  jobQueue.enqueue = originalJobEnqueue;
});
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});
function owned(
  source: "hitomi" | "nhentai",
  id = "1",
  patch: Partial<DoujinGallery> = {}
) {
  recordGalleryIdentity(gallery(source, id, patch));
  recordGalleryTags(source, gallery(source, id, patch));
}
function archive(
  name: string,
  title = "The Lantern Keeper",
  language = "en",
  artist = "Sample Artist"
) {
  const file = path.join(folder, name);
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          `<ComicInfo><Title>${title}</Title><Artist>${artist}</Artist><LanguageISO>${language}</LanguageISO></ComicInfo>`
        ),
      },
      { name: "001.jpg", data: Buffer.from("image") },
      { name: "002.png", data: Buffer.from("image") },
    ])
  );
  return file;
}
async function post(endpoint: string, body: unknown) {
  return api.request(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("merged Lovemare chapters show library ownership before download without fetching providers", async () => {
  let requests = 0;
  doujinProviders.hitomi.getGallery = async () => {
    requests++;
    throw Error("Lookup must not fetch a provider");
  };
  const merged = path.join(folder, "Lovemare");
  fs.mkdirSync(merged);
  for (const [_id, title, web] of [
    [
      "101",
      "Lovemare Jou",
      "https://hitomi.la/doujinshi/lovemare-jou-101.html",
    ],
    ["102", "Lovemare Ge", "https://hitomi.la/reader/102.html"],
  ]) {
    fs.writeFileSync(
      path.join(merged, `${title}.cbz`),
      buildZip([
        {
          name: "ComicInfo.xml",
          data: Buffer.from(
            `<ComicInfo><Series>Lovemare</Series><Title>${title}</Title><Writer>akatsuki myuuto</Writer><Web>${web}</Web><LanguageISO>ja</LanguageISO></ComicInfo>`
          ),
        },
        { name: "001.jpg", data: Buffer.from("image") },
      ])
    );
  }
  const items = ["Jou", "Ge", "Extra"].map((part, index) => ({
    source: "hitomi" as const,
    galleryId: String(101 + index),
    title: `Lovemare ${part}`,
    artists: ["akatsuki myuuto"],
    language: "Japanese",
    pageCount: 100,
  }));
  const response = await post("/downloads/library-matches", { items });
  assert.equal(response.status, 200);
  const { reports } = await readJson(response);
  assert.equal(requests, 0);
  assert.equal(reports[0].matches[0].confirmed, true);
  assert.equal(reports[1].matches[0].confirmed, true);
  assert.equal(reports[0].matches[0].status, "In library");
  assert.equal(
    reports[2].matches.length,
    0,
    "A different chapter by the same artist stays downloadable"
  );
  assert.equal(reports[0].matches[0].title, "Lovemare Jou");
});

test("merged chapters retain title matching across providers, without treating the series title as every chapter", async () => {
  const file = archive(
    "Chapter 01.cbz",
    "Lovemare Jou",
    "ja",
    "akatsuki myuuto"
  );
  const { setComicInfoFields } = await import("../src/lib/cbz.js");
  await setComicInfoFields(file, { Series: "Lovemare" });
  const items = [
    {
      ...gallery("nhentai", "201"),
      title: "Lovemare Jou",
      artists: ["akatsuki myuuto"],
      language: "Japanese",
      pageCount: 2,
    },
    {
      ...gallery("nhentai", "202"),
      title: "Lovemare Ge",
      artists: ["akatsuki myuuto"],
      language: "Japanese",
      pageCount: 2,
    },
  ];
  const check = await lookupLibraryMatches(items);
  assert.equal(check.reports[0].matches[0].path, file);
  assert.equal(check.reports[0].matches[0].confirmed, false);
  assert.equal(check.reports[1].matches.length, 0);
  assert.equal(
    (await lookupLibraryMatches([{ ...items[0], language: "English" }]))
      .reports[0].matches.length,
    0
  );
});

test("source links and generated filename IDs survive renamed metadata and reject lookalike hosts", async () => {
  const { setComicInfoFields } = await import("../src/lib/cbz.js");
  const file = archive("Renamed [hitomi-301].cbz", "Lovemare", "ja", "");
  await setComicInfoFields(file, {
    Web: "https://nhentai.net/g/401/; https://hitomi.la.example.com/reader/999.html",
  });
  const input = [
    gallery("hitomi", "301"),
    gallery("nhentai", "401"),
    gallery("hitomi", "999"),
  ];
  const check = await lookupLibraryMatches(input);
  assert.ok(check.reports[0].matches[0].confirmed);
  assert.ok(check.reports[1].matches[0].confirmed);
  assert.equal(check.reports[2].matches.length, 0);
  assert.equal(
    (await findDuplicateReports([input[0]])).reports[0].matches[0].confirmed,
    true,
    "Enqueue also checks exact local provenance"
  );
});

test("Discover flags a provider ID in a filename even when the CBZ has no ComicInfo", async () => {
  const file = path.join(folder, "Renamed [hitomi-301].cbz");
  fs.writeFileSync(
    file,
    buildZip([{ name: "001.jpg", data: Buffer.from("image") }])
  );
  const { mtimeMs, size } = fs.statSync(file);
  getDb()
    .insert(schema.untaggedArchives)
    .values({ path: file, stamp: `v5:${mtimeMs}:${size}` })
    .run();
  closeDb();
  const { reports } = await lookupLibraryMatches([
    gallery("hitomi", "301"),
    gallery("nhentai", "301"),
  ]);
  assert.equal(reports[0].matches[0]?.confirmed, true);
  assert.equal(reports[0].matches[0].path, file);
  assert.deepEqual(reports[1].matches, []);
});

test("Discover flags known copies even when All Sources returns null metadata in the same batch", async () => {
  archive("Renamed [hitomi-301].cbz");
  const response = await post("/downloads/library-matches", {
    items: [
      gallery("hitomi", "301"),
      { ...gallery("nhentai", "302"), language: null, pageCount: null },
    ],
  });
  assert.equal(response.status, 200);
  const { reports } = await readJson(response);
  assert.equal(reports[0].matches[0].confirmed, true);
  assert.equal(reports[1].matches[0].confirmed, false);
  assert.deepEqual(reports[1].matches[0].reasons, [
    "Same title",
    "Same artist",
  ]);
});

test("Discover flags an owned gallery despite a credit page or a missing artist tag", async () => {
  const pages = Array.from(
    { length: 24 },
    (_, i) => `https://fixture.invalid/${i}.jpg`
  );
  owned("nhentai", "1", { pages, pageCount: 24 });
  const item = {
    source: "hitomi",
    galleryId: "2",
    title: "The Lantern Keeper",
    artists: ["Sample Artist"],
    language: "English",
    pageCount: 24,
  };
  const response = await post("/downloads/library-matches", {
    items: [
      item,
      { ...item, galleryId: "3", pageCount: 25 },
      {
        ...item,
        galleryId: "4",
        artists: [],
        title: "[Circle (Sample Artist)] The Lantern Keeper",
      },
      { ...item, galleryId: "5", artists: [], groups: ["Sample Artist"] },
      {
        ...item,
        galleryId: "6",
        title: "灯籠の守り人の物語",
        titleAlt: item.title,
      },
      { ...item, galleryId: "7", source: "nhentai" },
    ],
  });
  assert.equal(response.status, 200);
  const { reports } = await readJson(response);
  assert.equal(reports.length, 6);
  for (const report of reports) {
    assert.equal(report.matches.length, 1, report.galleryId);
    assert.equal(report.matches[0].confirmed, false);
  }
  assert.ok(reports[1].matches[0].reasons.includes("Similar page count"));
  assert.ok(reports[2].matches[0].reasons.includes("Matching credit"));
});

test("Discover keeps conflicting metadata and different chapters separate", async () => {
  owned("nhentai", "1", { pages: Array<string>(24).fill("page") });
  const item = { ...gallery("hitomi", "2"), pageCount: 24 };
  for (const patch of [
    { pageCount: 27 },
    { pageCount: 25, language: "Japanese" },
    { pageCount: 25, artists: ["Other Artist"] },
    { pageCount: 25, artists: [], groups: ["Sample Artist"] },
    { pageCount: 25, title: "The Lantern Keeper [Extra]" },
    { pageCount: 25, title: "The Lantern Keeper 2" },
    { artists: [], groups: ["Other Circle"] },
    { artists: [], title: "[Another Artist] The Lantern Keeper" },
  ]) {
    const { reports } = await lookupLibraryMatches([{ ...item, ...patch }]);
    assert.deepEqual(reports[0].matches, [], JSON.stringify(patch));
  }
});

test("original chapter filenames remain metadata evidence after replacing the chapter title with the series title", async () => {
  archive("Lovemare Jou.cbz", "Lovemare", "ja", "akatsuki myuuto");
  const input = {
    ...gallery("nhentai", "701"),
    title: "Lovemare Jou",
    artists: ["akatsuki myuuto"],
    language: "Japanese",
    pageCount: 2,
  };
  const check = await lookupLibraryMatches([
    input,
    { ...input, galleryId: "702", title: "Lovemare Ge" },
  ]);
  assert.equal(check.reports[0].matches[0].confirmed, false);
  assert.equal(check.reports[1].matches.length, 0);
});

test("library lookup includes persisted ownership with cleared history and does not mark unseen result pairs owned", async () => {
  getDb()
    .insert(schema.ownedGalleries)
    .values({ source: "hitomi", galleryId: "1" })
    .run();
  const check = await lookupLibraryMatches([
    gallery("hitomi", "1", { artists: [] }),
    gallery("nhentai", "2", { title: "Unseen Work" }),
    gallery("hitomi", "3", { title: "Unseen Work" }),
  ]);
  assert.equal(check.reports[0].matches[0].confirmed, true);
  assert.equal(check.reports[0].matches[0].status, "Owned");
  assert.equal(check.reports[1].matches.length, 0);
  assert.equal(check.reports[2].matches.length, 0);
});

test("library lookup upgrades old cached archive records and validates untrusted result metadata", async () => {
  const file = archive("Old cache.cbz");
  const { setComicInfoFields } = await import("../src/lib/cbz.js");
  await setComicInfoFields(file, { Web: "https://hitomi.la/501" });
  const stat = fs.statSync(file);
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: `duplicate-file:${file}`,
      valueJson: JSON.stringify({
        source: "library",
        galleryId: file,
        path: file,
        title: "Old renamed title",
        artists: [],
        stamp: `${stat.mtimeMs}:${stat.size}`,
      }),
    })
    .run();
  assert.equal(
    (await lookupLibraryMatches([gallery("hitomi", "501")])).reports[0]
      .matches[0].confirmed,
    true
  );
  for (const items of [
    [],
    [null],
    [{ source: "unknown", galleryId: "1", title: "Title", artists: [] }],
    [{ ...gallery("hitomi"), artists: [7] }],
    [{ ...gallery("hitomi"), groups: [7] }],
    [{ ...gallery("hitomi"), titleAlt: 7 }],
    [{ ...gallery("hitomi"), language: 7 }],
    [{ ...gallery("hitomi"), pageCount: -1 }],
  ])
    assert.equal(
      (await post("/downloads/library-matches", { items })).status,
      400
    );
});

test("normalizes source wrappers, punctuation, artist separators, Unicode and language aliases", () => {
  const a = gallery("hitomi", "1", {
    title: "(C100) [Circle] The Lantern Keeper [English] [Team]",
    artists: ["Ｓａｍｐｌｅ_Ａｒｔｉｓｔ"],
    pageCount: 2,
  });
  const b = gallery("nhentai", "2", { language: "eng", pageCount: 2 });
  assert.equal(duplicateReasons(a, b).length, 4);
});
test("does not collapse translations, different editions, chapter numbers, or artists", () => {
  const a = { ...gallery("hitomi"), pageCount: 2 };
  for (const patch of [
    { language: "Japanese" },
    { pageCount: 3 },
    { artists: ["Someone else"] },
    { title: "The Lantern Keeper 2" },
    { title: "The Lantern Keeper [2]" },
    { title: "The Lantern Keeper [Final]" },
    { artists: [] },
  ])
    assert.deepEqual(
      duplicateReasons(a, { ...gallery("nhentai"), pageCount: 2, ...patch }),
      []
    );
});
test("alternate titles match but missing language/page data stays possible metadata evidence", () => {
  const a = gallery("hitomi", "1", {
    title: "灯籠の守り人の物語",
    titleAlt: "The Lantern Keeper",
  });
  const reasons = duplicateReasons(a, {
    ...gallery("nhentai"),
    language: null,
  });
  assert.deepEqual(reasons, ["Same title", "Same artist"]);
});

const result = (
  title: string,
  patch: Partial<DoujinGallery & { pageCount: number }> = {}
) => ({
  ...gallery("hitomi", "9", {
    title,
    artists: ["mana"],
    language: undefined,
  }),
  pageCount: 20,
  ...patch,
});

test("renamed and re-annotated titles match only with the same artist and identical page count", () => {
  const library = {
    source: "library",
    galleryId: "x",
    path: "x",
    title: "(Mana) Ganyu",
    titleAlt: "(Mana) Ganyu",
    artists: ["mana"],
    pageCount: 20,
  };
  for (const title of [
    "Ganyu",
    "[mana] Ganyu (Genshin Impact) [English]",
    "(C99) [Circle (mana)] Ganyu (Genshin Impact) [Digital]",
    "【mana】 Ganyu",
    "ガンユウ | Ganyu",
  ])
    assert.deepEqual(
      duplicateReasons(result(title), library),
      ["Same title", "Same artist", "Same page count"],
      title
    );
  // Without an exact page count, a loose title is not evidence; nor is another artist's work.
  for (const [title, patch] of [
    ["Ganyu", { pageCount: undefined }],
    ["Ganyu", { pageCount: 21 }],
    ["Ganyu", { artists: ["someone"] }],
    ["Gan", {}],
  ] satisfies [string, Parameters<typeof result>[1]][])
    assert.deepEqual(
      duplicateReasons(result(title, patch), library),
      [],
      `${title} ${JSON.stringify(patch)}`
    );
  // Part, sequel and numbering annotations are never stripped, even with equal page counts.
  for (const [a, b] of [
    ["Lovemare (Jou)", "Lovemare (Ge)"],
    ["Ganyu (2)", "Ganyu"],
    ["Ganyu (Zenpen)", "Ganyu (Kouhen)"],
    ["Ganyu (II)", "Ganyu"],
    ["Ganyu (Part 2)", "Ganyu"],
    ["Ganyu (Extra)", "Ganyu"],
    ["ガンユウ (上)", "ガンユウ (下)"],
    ["ガンユウ (後編)", "ガンユウ"],
    ["Ganyu 2", "Ganyu"],
    ["Ganyu After", "Ganyu"],
  ])
    assert.deepEqual(
      duplicateReasons(result(a), { ...library, title: b, titleAlt: b }),
      [],
      `${a} vs ${b}`
    );
  // A translation-group tag that merely contains 中 is still an annotation.
  assert.equal(
    duplicateReasons(result("ガンユウ [中国翻訳]"), {
      ...library,
      title: "ガンユウ",
      titleAlt: undefined,
    }).length,
    3
  );
});
test("a renamed library archive is a possible duplicate and keeps the gallery out of recommendations", async () => {
  archive("(Mana) Ganyu.cbz", "(Mana) Ganyu", "en", "mana");
  const item = {
    source: "hitomi" as const,
    galleryId: "2001",
    title: "Ganyu",
    artists: ["mana"],
    language: "English",
    pageCount: 2,
  };
  const check = await lookupLibraryMatches([
    item,
    { ...item, galleryId: "2002", pageCount: 3 },
    { ...item, galleryId: "2003", title: "Ganyu 2" },
  ]);
  assert.equal(check.reports[0].matches.length, 1);
  assert.equal(
    check.reports[0].matches[0].confirmed,
    false,
    "Metadata evidence is never a confirmed copy"
  );
  assert.equal(check.reports[1].matches.length, 0);
  assert.equal(check.reports[2].matches.length, 0);
  assert.deepEqual(
    [
      ...(await findOwnedWorkKeys([
        item,
        { ...item, galleryId: "2002", pageCount: 3 },
        { ...item, galleryId: "2003", title: "Ganyu 2" },
      ])),
    ],
    ["hitomi:2001", "hitomi:2002"],
    "recommendations also hide a release with an extra page"
  );
});

test("an owned work is recognized in any release, and a different work never is", () => {
  const copy = {
    source: "library",
    galleryId: "x",
    path: "x",
    title: "The Lantern Keeper",
    artists: ["mana"],
    language: "english",
    pageCount: 24,
  };
  const incoming = {
    ...copy,
    source: "hitomi",
    galleryId: "9",
    path: undefined,
  };
  for (const [name, patch] of [
    ["same release", {}],
    ["an extra credit page", { pageCount: 25 }],
    ["another language", { language: "japanese" }],
    ["an uncensored edition", { title: "The Lantern Keeper [Decensored]" }],
    ["credited to the circle", { artists: ["Moonlit"], groups: ["Mana"] }],
    [
      "credited in the title",
      { artists: ["m."], title: "(C97) [Moonlit (Mana)] The Lantern Keeper" },
    ],
    ["unknown length", { pageCount: undefined }],
  ] satisfies [string, Partial<GalleryIdentity>][])
    assert.equal(isOwnedWork({ ...incoming, ...patch }, copy), true, name);
  for (const [name, patch] of [
    ["a sequel", { title: "The Lantern Keeper 2" }],
    ["another part", { title: "The Lantern Keeper (Kouhen)" }],
    ["another artist", { artists: ["someone else"] }],
    ["a much longer work", { pageCount: 60 }],
    ["another title", { title: "The Moth Collector" }],
  ] satisfies [string, Partial<GalleryIdentity>][])
    assert.equal(isOwnedWork({ ...incoming, ...patch }, copy), false, name);
});

test("a copy the check missed is named by its artist and title or length", async () => {
  archive("Lantern.cbz", "The Lantern Keeper", "en", "mana");
  await scanLibraryArchives();
  const item = {
    source: "hitomi",
    galleryId: "3001",
    title: "Lantern Keepers",
    artists: ["mana"],
    pageCount: 30,
  };
  assert.equal(closestOwnedCopy(item), "The Lantern Keeper");
  assert.equal(
    closestOwnedCopy({ ...item, title: "灯籠の守り人", pageCount: 2 }),
    "The Lantern Keeper",
    "a translated title still has the same length"
  );
  assert.equal(closestOwnedCopy({ ...item, title: "Moth" }), null);
  assert.equal(closestOwnedCopy({ ...item, artists: ["someone"] }), null);
});

test("duplicate reports, library matches, and recommendation checks share probes until external deletion expires", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const file = archive("Owned.cbz");
  const [incoming] = await prepareDuplicateCheck([
    { source: "nhentai", galleryId: "2" },
  ]);
  const existsSync = fs.existsSync;
  const probes = t.mock.method(fs.promises, "access");
  t.mock.method(fs, "existsSync", (candidate: fs.PathLike) => {
    assert.notEqual(candidate, file, "Owned Copy checks must not block");
    return existsSync(candidate);
  });

  assert.equal(
    (await findDuplicateReports([incoming])).reports[0].matches[0].path,
    file
  );
  assert.equal(
    (await lookupLibraryMatches([incoming])).reports[0].matches[0].path,
    file
  );
  assert.deepEqual(await findOwnedWorkKeys([incoming]), new Set(["nhentai:2"]));

  await fs.promises.unlink(file);
  t.mock.timers.tick(4_999);
  assert.equal(
    (await findDuplicateReports([incoming])).reports[0].matches.length,
    1
  );
  assert.equal(probes.mock.callCount(), 1);
  t.mock.timers.tick(10_001);
  assert.deepEqual(
    (await findDuplicateReports([incoming])).reports[0].matches,
    []
  );
  assert.deepEqual(
    (await lookupLibraryMatches([incoming])).reports[0].matches,
    []
  );
  assert.deepEqual(await findOwnedWorkKeys([incoming]), new Set());
  assert.equal(probes.mock.callCount(), 2);
});

test("disk verification filters one inspection of the supplied metadata for duplicates and Better Editions", async (t) => {
  const kept = archive("Kept.cbz");
  const gone = archive("Gone.cbz", "The Lantern Keeper [Uncensored]");
  await scanLibraryArchives();
  fs.unlinkSync(gone);
  const incoming = gallery("nhentai", "2", { pageCount: 2 });
  const access = fs.promises.access;
  t.mock.method(fs.promises, "access", (file: string) => {
    // The caller can change its search metadata while the NAS answers.
    incoming.title = "An unrelated work";
    return access(file);
  });
  const reports = await findDuplicateReports([incoming]);
  assert.deepEqual(
    reports.reports[0].matches.map((match) => match.path),
    [kept]
  );
  invalidateDuplicateLibrary();
  incoming.title = "The Lantern Keeper [Uncensored]";
  const verdicts = await findBetterEditions([incoming]);
  assert.equal(verdicts.get("nhentai:2")?.path, kept);
});

test("preview metadata alone does not make a gallery owned; paused work does, failed work does not", async () => {
  recordGalleryIdentity(gallery("hitomi"));
  const incoming = await prepareDuplicateCheck([
    { source: "nhentai", galleryId: "2" },
  ]);
  assert.equal(
    (await findDuplicateReports(incoming)).reports[0].matches.length,
    0
  );
  const id = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({ source: "hitomi", galleryId: "1", status: "paused" })
      .run().lastInsertRowid
  );
  assert.equal(
    (await findDuplicateReports(incoming)).reports[0].matches[0].taskId,
    id
  );
  getDb().delete(schema.downloadQueue).run();
  getDb()
    .insert(schema.downloadQueue)
    .values({ source: "hitomi", galleryId: "1", status: "failed" })
    .run();
  assert.equal(
    (await findDuplicateReports(incoming)).reports[0].matches.length,
    0
  );
});
test("ownership and older tag profiles survive clearing queue history", async () => {
  getDb()
    .insert(schema.ownedGalleries)
    .values({ source: "hitomi", galleryId: "legacy" })
    .run();
  getDb()
    .insert(schema.galleryTags)
    .values({
      source: "hitomi",
      galleryId: "legacy",
      title: "The Lantern Keeper",
      artistsJson: '["Sample Artist"]',
      language: "English",
    })
    .run();
  owned("hitomi", "modern");
  const check = await findDuplicateReports(
    await prepareDuplicateCheck([{ source: "nhentai", galleryId: "2" }])
  );
  assert.equal(check.reports[0].matches.length, 2);
  assert.ok(
    check.reports[0].matches.every((match) => match.status === "Owned")
  );
});
test("local CBZ ComicInfo and actual page counts match independently of download history", async () => {
  const file = archive("Local.cbz");
  const input = await prepareDuplicateCheck([
    { source: "nhentai", galleryId: "2" },
  ]);
  const match = (await findDuplicateReports(input)).reports[0].matches[0];
  assert.equal(match.path, file);
  assert.equal(match.pageCount, 2);
  assert.equal(match.source, "library");
  assert.equal(
    (await findDuplicateReports(input, [file])).reports[0].matches.length,
    0
  );
  fs.unlinkSync(file);
  invalidateDuplicateLibrary();
  assert.equal(
    (await findDuplicateReports(input)).reports[0].matches.length,
    0
  );
});

test("publishing a download clears a missing-file probe without a library walk", async (t) => {
  const file = archive("Downloaded.cbz");
  await scanLibraryArchives();
  fs.unlinkSync(file);
  const items = [gallery("nhentai", "2")];
  assert.deepEqual(await findOwnedWorkKeys(items), new Set());
  const listing = t.mock.method(fs.promises, "readdir");
  archive("Downloaded.cbz");
  await noteDownloadedArchive(file, gallery("hitomi"));
  assert.equal(
    (await lookupLibraryMatches(items)).reports[0].matches[0].path,
    file
  );
  assert.equal(listing.mock.callCount(), 0);
});

test("a merge replaces the old path immediately and keeps unrelated disk probes warm", async (t) => {
  const file = archive("Moving.cbz");
  const retained = archive("Retained.cbz");
  fs.writeFileSync(path.join(folder, "Unreadable.cbz"), "bad zip");
  const target = path.join(folder, "Series");
  const items = [gallery("nhentai", "2")];
  assert.equal(
    (await lookupLibraryMatches(items)).reports[0].matches.length,
    2
  );
  const access = t.mock.method(fs.promises, "access");
  const listing = t.mock.method(fs.promises, "readdir");
  const merge = await mergeCbzFiles([file], target);
  assert.deepEqual(merge.failed, []);
  const { reports, warnings } = await lookupLibraryMatches(items);
  assert.ok(warnings.some((warning) => warning.includes("Unreadable.cbz")));
  assert.deepEqual(
    new Set(reports[0].matches.map((match) => match.path)),
    new Set([retained, merge.moved[0]])
  );
  assert.ok(!access.mock.calls.some((call) => call.arguments[0] === retained));
  assert.ok(!listing.mock.calls.some((call) => call.arguments[0] === folder));
});

test("canonical merge writes and configured root aliases share a single live archive identity", async (t) => {
  const alias = folder + "-link";
  try {
    fs.symlinkSync(folder, alias, "junction");
  } catch {
    t.skip("directory links unavailable");
    return;
  }
  const source = archive("Moving.cbz");
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: alias });
  const items = [gallery("nhentai", "2")];
  const matches = async () =>
    (await lookupLibraryMatches(items)).reports[0].matches;
  assert.equal((await matches()).length, 1);
  const listing = t.mock.method(fs.promises, "readdir");
  const target = path.join(folder, "Series");
  const merge = await mergeCbzFiles([source], target);
  assert.deepEqual(merge.failed, []);
  assert.deepEqual(
    (await matches()).map((m) => m.path),
    merge.moved
  );
  const linked = path.join(alias, "Series", path.basename(merge.moved[0]));
  invalidateDuplicateArchive(linked);
  assert.deepEqual(
    (await matches()).map((m) => m.path),
    merge.moved
  );
  assert.equal(
    (await findDuplicateReports(items, [linked])).reports[0].matches.length,
    0
  );
  assert.equal(listing.mock.callCount(), 0);
  rememberDuplicateLibraryRoots([
    kavitaLibrary({ id: 1, name: "Library", paths: [folder] }),
  ]);
  assert.equal((await scanLibraryArchives()).copies.length, 1);
  // Only the configured root is a trusted alias, not arbitrary child links.
  const outside = fs.mkdtempSync(path.join(dataDir, "other-"));
  fs.copyFileSync(linked, path.join(outside, "Other.cbz"));
  fs.symlinkSync(outside, path.join(folder, "child"), "junction");
  invalidateDuplicateArchive(path.join(alias, "child", "Other.cbz"));
  assert.equal((await scanLibraryArchives()).copies.length, 1);
  fs.unlinkSync(linked);
  invalidateDuplicateFolder(target);
  assert.deepEqual(await matches(), []);
});

test("upgrading a library adds untagged stamps and keeps existing duplicate identities", async () => {
  const { migrateSchema } = await import("../src/db/migrations.js");
  const legacy = new Database(":memory:");
  try {
    migrateSchema(legacy);
    legacy.exec(`
      DROP TABLE untagged_archives;
      DELETE FROM schema_migrations WHERE version >= 33;
      INSERT INTO key_value_store VALUES ('duplicate-file:kept.cbz', '{}');
    `);
    migrateSchema(legacy);
    legacy.exec(
      "INSERT INTO untagged_archives (path, stamp) VALUES ('missing.cbz', 'v5:100:1000')"
    );
    migrateSchema(legacy);
    assert.deepEqual(
      legacy.prepare("SELECT stamp FROM untagged_archives").get(),
      { stamp: "v5:100:1000" }
    );
    assert.deepEqual(
      legacy
        .prepare(
          "SELECT value_json FROM key_value_store WHERE key = 'duplicate-file:kept.cbz'"
        )
        .get(),
      { value_json: "{}" }
    );
  } finally {
    legacy.close();
  }
});

test("a forced filesystem refresh reuses stored identities until SQLite reports a write", async (t) => {
  archive("Cached.cbz");
  const { copies } = await scanLibraryArchives();
  const prepare = t.mock.method(Database.prototype, "prepare");
  invalidateDuplicateLibrary();
  assert.deepEqual((await scanLibraryArchives()).copies, copies);
  assert.ok(
    !prepare.mock.calls.some(({ arguments: [query] }) =>
      /^select\b.*\bvalue_json\b.*\bkey_value_store\b.*>=/i.test(query)
    )
  );
  getDb().delete(schema.keyValueStore).run();
  assert.deepEqual((await scanLibraryArchives()).copies, []);
});

test("untagged stamps survive restart, refresh on change and are pruned on disappearance", async (t) => {
  const file = archive("Missing.cbz", "", "en", "");
  const restart = async () => {
    closeDb();
    initDb();
    const restarted: typeof import("../src/services/galleryDuplicates.js") =
      await import(
        `../src/services/galleryDuplicates.js?restart=${++instance}`
      );
    return restarted.scanLibraryArchives();
  };
  let instance = 0;
  assert.deepEqual((await scanLibraryArchives()).missingMetadata, [file]);
  const open = t.mock.method(fs.promises, "open");
  assert.deepEqual((await restart()).missingMetadata, [file]);
  assert.equal(open.mock.callCount(), 0);

  archive("Missing.cbz", "Changed title", "en", "");
  assert.deepEqual((await restart()).missingMetadata, [file]);
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual((await restart()).missingMetadata, [file]);
  assert.equal(open.mock.callCount(), 1);

  // Move it back with exactly the old stamp. A pruned file must be read again.
  fs.renameSync(file, file + ".away");
  assert.deepEqual((await restart()).missingMetadata, []);
  fs.renameSync(file + ".away", file);
  assert.deepEqual((await restart()).missingMetadata, [file]);
  assert.equal(open.mock.callCount(), 2);
  archive("Missing.cbz");
  assert.equal((await restart()).copies[0].path, file);
});

test("warm library copies and badges match what a restarted server reads back", async () => {
  const items = [gallery("nhentai", "2")];
  archive("Unlabelled.cbz", "The Lantern Keeper", "");
  const copies = await scanLibraryArchives();
  const badges = await lookupLibraryMatches(items);
  assert.equal(copies.copies.length, 1);

  // A second module instance holds no in-memory state, as after a restart.
  const restarted: typeof import("../src/services/galleryDuplicates.js") =
    await import(`../src/services/galleryDuplicates.js?restart=${Date.now()}`);
  assert.deepStrictEqual(await restarted.scanLibraryArchives(), copies);
  assert.deepStrictEqual(await restarted.lookupLibraryMatches(items), badges);
});

test(
  "warm card badges use the previous scan while one refresh runs",
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const first = archive("First.cbz");
    const items = [gallery("nhentai", "2")];
    const initial = await lookupLibraryMatches(items);
    assert.deepEqual(
      initial.reports[0].matches.map((match) => match.path),
      [first]
    );

    const second = archive("Second.cbz");
    t.mock.timers.tick(5 * 60_000);
    const statStarted = Promise.withResolvers<void>();
    const releaseStat = Promise.withResolvers<void>();
    const stat = fs.promises.stat;
    let visits = 0;
    t.mock.method(
      fs.promises,
      "stat",
      async (...args: Parameters<typeof stat>) => {
        if (args[0] === second) {
          visits++;
          statStarted.resolve();
          await releaseStat.promise;
        }
        return stat(...args);
      }
    );

    const badges = Promise.all([
      lookupLibraryMatches(items),
      lookupLibraryMatches(items),
    ]);
    await statStarted.promise;
    // Matched archives are still probed on disk, but the held refresh is not awaited.
    const warm = await Promise.race([badges, delay(2000, null)]);
    releaseStat.resolve();
    await scanLibraryArchives();

    assert.deepEqual(warm, [initial, initial]);
    assert.equal(visits, 1);
    const refreshed = await lookupLibraryMatches(items);
    assert.deepEqual(
      refreshed.reports[0].matches.map((match) => match.path),
      [first, second]
    );
  }
);

test(
  "the scan checks archive stamps before reading ComicInfo from changed archives",
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const changed = archive("Changed.cbz");
    const unchanged = archive("Unchanged.cbz");
    await scanLibraryArchives();
    archive("Changed.cbz", "The Midnight Voyage");
    t.mock.timers.tick(5 * 60_000);

    const checkedChange = Promise.withResolvers<void>();
    const releaseStat = Promise.withResolvers<void>();
    const stat = fs.promises.stat;
    t.mock.method(
      fs.promises,
      "stat",
      async (...args: Parameters<typeof stat>) => {
        if (args[0] === unchanged) await releaseStat.promise;
        const stats = await stat(...args);
        if (args[0] === changed) checkedChange.resolve();
        return stats;
      }
    );
    const open = t.mock.method(fs.promises, "open");
    const refresh = scanLibraryArchives();
    await checkedChange.promise;
    await setImmediate();
    const readsDuringStat = open.mock.callCount();
    releaseStat.resolve();

    const { copies } = await refresh;
    assert.equal(readsDuringStat, 0);
    assert.deepEqual(
      open.mock.calls.map(({ arguments: [file] }) => file),
      [changed]
    );
    assert.equal(
      copies.find((copy) => copy.path === changed)?.title,
      "The Midnight Voyage"
    );
  }
);

test("badge lookups keep the previous scan after a failed refresh and retry on the next lookup", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.method(console, "warn", () => {});
  const changed = archive("Changed.cbz");
  const removed = archive("Removed.cbz", "The Midnight Voyage");
  const items = [gallery("nhentai", "2")];
  const initial = await lookupLibraryMatches(items);
  assert.deepEqual(
    initial.reports[0].matches.map((match) => match.path),
    [changed]
  );

  archive("Changed.cbz", "The Last Beacon");
  fs.unlinkSync(removed);
  getDb().run(sql`
    CREATE TEMP TRIGGER fail_scan_prune BEFORE DELETE ON key_value_store
    WHEN OLD.key LIKE 'duplicate-file:%'
    BEGIN SELECT RAISE(ABORT, 'fixture scan failed'); END
  `);
  t.mock.timers.tick(5 * 60_000);

  try {
    assert.deepEqual(await lookupLibraryMatches(items), initial);
    await assert.rejects(scanLibraryArchives(), /fixture scan failed/);
  } finally {
    getDb().run(sql`DROP TRIGGER fail_scan_prune`);
  }

  const retrying = await lookupLibraryMatches(items);
  await scanLibraryArchives();
  assert.deepEqual(retrying, initial);
  assert.deepEqual((await lookupLibraryMatches(items)).reports[0].matches, []);
});

test(
  "enqueue waits for the expired library scan and reviews a newly discovered duplicate",
  { timeout: 5000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
    const items = [gallery("nhentai", "2")];
    await scanLibraryArchives();
    const file = archive("New.cbz");
    t.mock.timers.tick(5 * 60_000);

    const statStarted = Promise.withResolvers<void>();
    const releaseStat = Promise.withResolvers<void>();
    const stat = fs.promises.stat;
    t.mock.method(
      fs.promises,
      "stat",
      async (...args: Parameters<typeof stat>) => {
        if (args[0] === file) {
          statStarted.resolve();
          await releaseStat.promise;
        }
        return stat(...args);
      }
    );

    const badges = await lookupLibraryMatches(items);
    await statStarted.promise;
    const enqueue = post("/downloads", { source: "nhentai", galleryId: "2" });
    const beforeRefresh = await Promise.race([enqueue, setImmediate(null)]);
    releaseStat.resolve();

    const response = await enqueue;
    assert.deepEqual(badges.reports[0].matches, []);
    assert.equal(beforeRefresh, null);
    assert.equal(response.status, 409);
    assert.equal((await readJson(response)).error, "possible-duplicate");
    assert.equal(queued, 0);
  }
);

test("refresh removes stale local metadata and reports unreadable archives", async () => {
  const file = archive("Changed.cbz");
  assert.equal(
    (
      await findDuplicateReports(
        await prepareDuplicateCheck([{ source: "nhentai", galleryId: "2" }])
      )
    ).reports[0].matches.length,
    1
  );
  fs.writeFileSync(
    file,
    buildZip([{ name: "001.jpg", data: Buffer.from("image") }])
  );
  fs.writeFileSync(path.join(folder, "Broken.cbz"), "broken");
  const check = await findDuplicateReports(
    await prepareDuplicateCheck([{ source: "nhentai", galleryId: "2" }], true)
  );
  assert.equal(check.reports[0].matches.length, 0);
  assert.ok(check.warnings.some((warning) => warning.includes("Broken.cbz")));
});
test("batch catches equivalent galleries selected from different providers", async () => {
  const check = await findDuplicateReports(
    await prepareDuplicateCheck([
      { source: "hitomi", galleryId: "1" },
      { source: "nhentai", galleryId: "2" },
    ])
  );
  assert.ok(
    check.reports.every(
      (report) =>
        report.matches.length === 1 &&
        report.matches[0].status === "In selection"
    )
  );
});
test("download API blocks possible duplicates without starting work and supports explicit override", async () => {
  owned("hitomi");
  const body = { source: "nhentai", galleryId: "2" };
  const blocked = await post("/downloads", body);
  assert.equal(blocked.status, 409);
  assert.equal((await readJson(blocked)).error, "possible-duplicate");
  assert.equal(queued, 0);
  assert.equal(
    (await post("/downloads", { ...body, allowDuplicate: "true" })).status,
    409
  );
  assert.equal(
    (await post("/downloads", { ...body, allowDuplicate: true })).status,
    202
  );
  assert.equal(queued, 1);
});

const ehentaiItem = {
  source: "ehentai",
  galleryId: "3300002-0a0b0c0d0e",
  url: "https://exhentai.org/g/3300002/0a0b0c0d0e/",
} as const;
const ehentaiPath = new URL(ehentaiItem.url).pathname;
const viewerPaths = ["/s/1111111111/3300002-1", "/s/2222222222/3300002-2"];

function saveEhentaiSession(site: "e-hentai" | "exhentai", pass = "hashhash") {
  saveEhentaiAccount({
    site,
    session: {
      ipb_member_id: "77",
      ipb_pass_hash: pass,
      igneous: "fixture",
    },
    expectedRevision: getAccountRevision(),
  });
}

function gdataReply() {
  return {
    contentType: "application/json",
    body: JSON.stringify({
      gmetadata: [
        {
          gid: 3300002,
          token: "0a0b0c0d0e",
          title: "Lantern &amp; Moon",
          title_jpn: "月の灯り",
          filecount: "2",
          tags: [
            "language:translated",
            "language:turkish",
            "artist:sample artist",
            "other:uncensored",
          ],
        },
      ],
    }),
  };
}

function ehentaiGalleryHtml(page: number) {
  return `<h1 id="gn">Lantern &amp; Moon</h1><h1 id="gj">月の灯り</h1>
    <div id="gdd"><table>
      <tr><td>Length:</td><td>2 pages</td></tr>
      <tr><td>Language:</td><td>Turkish TR</td></tr>
    </table></div>
    <div id="taglist">
      <a id="ta_artist:sample_artist" href="/tag/artist:sample+artist">Sample Artist</a>
      <a id="ta_other:uncensored" href="/tag/other:uncensored">Uncensored</a>
    </div>
    ${page === 0 ? `<table class="ptt"><tr><td><a href="${ehentaiPath}?p=1">&gt;</a></td></tr></table>` : ""}
    <div id="gdt"><a href="${viewerPaths[page]}">Page</a></div>`;
}

const fastEhentaiLane = { minGapMs: 1, maxConcurrent: 4 };
const checkEhentaiDuplicates = () =>
  post("/downloads/duplicates", { items: [ehentaiItem] });

function ehentaiGalleryReply(request: { host: string; path: string }) {
  const { host } = request;
  if (host === "api.e-hentai.org" && request.path === "/api.php")
    return gdataReply();
  if (host === "exhentai.org" && request.path === ehentaiPath)
    return { body: ehentaiGalleryHtml(0) };
  if (host === "exhentai.org" && request.path === `${ehentaiPath}?p=1`)
    return { body: ehentaiGalleryHtml(1) };
  return undefined;
}

test("ExHentai enqueue returns the same duplicate report as full gallery resolution", async (t) => {
  saveEhentaiSession("exhentai");
  clearEhentaiGdataCache();
  resetEhentaiGate({ html: fastEhentaiLane, api: fastEhentaiLane });
  t.after(() => resetEhentaiGate());
  owned("hitomi", "1", {
    title: "月の灯り",
    language: "Turkish",
    tags: ["uncensored"],
  });
  owned("hitomi", "2", {
    title: "月の灯り",
    language: "English",
    tags: ["uncensored"],
  });
  const requests = stubEhentaiTransport(t, ehentaiGalleryReply);

  const blocked = await post("/downloads", ehentaiItem);
  const { error, ...report } = await readJson(blocked);
  assert.equal(blocked.status, 409);
  assert.equal(error, "possible-duplicate");
  assert.equal(queued, 0);
  assert.deepEqual(
    requests.map((request) => [request.host, request.path]),
    [["api.e-hentai.org", "/api.php"]]
  );

  const full = await resolveDuplicateGallery("ehentai", ehentaiItem.url, true);
  assert.deepEqual(
    report.reports[0].matches.map(
      (match: { galleryId: string }) => match.galleryId
    ),
    ["1"]
  );
  const expected = await findDuplicateReports([recordGalleryIdentity(full)]);
  assert.deepEqual(report, JSON.parse(JSON.stringify(expected)));
});

test("an ExHentai worker and preview resolve every page after a metadata-only preflight", async (t) => {
  saveEhentaiSession("exhentai");
  clearEhentaiGdataCache();
  resetEhentaiGate({
    html: fastEhentaiLane,
    api: fastEhentaiLane,
    image: fastEhentaiLane,
  });
  t.after(() => resetEhentaiGate());
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0]),
    Buffer.alloc(4096, 1),
  ]);
  const requests = stubEhentaiTransport(t, (request) => {
    const { host } = request;
    const index = viewerPaths.indexOf(request.path);
    if (host === "exhentai.org" && index >= 0)
      return {
        body: `<div id="i3"><img id="img" src="https://node1.hath.network:10101/h/page-${index + 1}.jpg"></div>`,
      };
    if (host === "node1.hath.network")
      return { body: jpeg, contentType: "image/jpeg" };
    return ehentaiGalleryReply(request);
  });
  const checked = await checkEhentaiDuplicates();
  assert.equal(checked.status, 200, await checked.text());
  assert.deepEqual(
    requests.map((request) => request.path),
    ["/api.php"]
  );

  const worker = new DownloadQueue(() => ({
    ...getDownloaderSettings(),
    maxImageConcurrency: 1,
  }));
  try {
    const id = worker.enqueue(
      "ehentai",
      ehentaiItem.galleryId,
      null,
      "cbz",
      undefined,
      undefined,
      undefined,
      undefined,
      ehentaiItem.url
    );
    await until(
      () => ["completed", "failed"].includes(worker.get(id)?.status ?? ""),
      "the ExHentai download"
    );
    const download = worker.get(id);
    assert.equal(
      download?.status,
      "completed",
      download?.errorMessage ?? undefined
    );
    assert.ok(download?.outputPath);
    assert.equal(
      (await readComicInfoAndImageCount(download.outputPath)).imageCount,
      2
    );
    assert.deepEqual(
      requests.map((request) => request.path),
      [
        "/api.php",
        ehentaiPath,
        `${ehentaiPath}?p=1`,
        viewerPaths[0],
        "/h/page-1.jpg",
        viewerPaths[1],
        "/h/page-2.jpg",
      ]
    );
  } finally {
    await worker.shutdown();
  }

  const preview = await post("/doujin/gallery", {
    source: "ehentai",
    idOrUrl: ehentaiItem.url,
  });
  const previewed = await readJson(preview);
  assert.equal(preview.status, 200, JSON.stringify(previewed));
  assert.equal(previewed.pageCount, 2);
  assert.deepEqual(
    previewed.previewPages.map((url: string) => {
      const encoded = new URL(url, "http://localhost").searchParams.get("u");
      assert.ok(encoded);
      return Buffer.from(encoded, "base64url").toString("utf8");
    }),
    viewerPaths.map((viewerPath) => `https://exhentai.org${viewerPath}`)
  );
});

test("E-Hentai preflight metadata expires after 20 minutes and on account or site changes", async (t) => {
  saveEhentaiSession("exhentai");
  clearEhentaiGdataCache();
  resetEhentaiGate({ api: { minGapMs: 0, maxConcurrent: 1 } });
  t.after(() => resetEhentaiGate());
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const requests = stubEhentaiTransport(t, ehentaiGalleryReply);
  const check = checkEhentaiDuplicates;

  assert.equal((await check()).status, 200);
  t.mock.timers.tick(19 * 60_000);
  assert.equal((await check()).status, 200);
  assert.equal(requests.length, 1);
  t.mock.timers.tick(2 * 60_000);
  assert.equal((await check()).status, 200);
  assert.equal(requests.length, 2);

  // Outlast the provider's 5-minute gdata cache, not the 20-minute preflight.
  t.mock.timers.tick(6 * 60_000);
  saveEhentaiSession("exhentai", "newhash");
  assert.equal((await check()).status, 200);
  assert.equal(requests.length, 3);
  t.mock.timers.tick(6 * 60_000);
  saveEhentaiAccount({
    site: "e-hentai",
    expectedRevision: getAccountRevision(),
  });
  assert.equal((await check()).status, 200);
  assert.equal(requests.length, 4);
  assert.ok(requests.every(({ host }) => host === "api.e-hentai.org"));
});

test("concurrent cross-source requests cannot both bypass review", async () => {
  const responses = await Promise.all([
    post("/downloads", { source: "hitomi", galleryId: "1" }),
    post("/downloads", { source: "nhentai", galleryId: "2" }),
  ]);
  assert.deepEqual(
    responses.map((response) => response.status).toSorted((a, b) => a - b),
    [202, 409]
  );
  assert.equal(queued, 1);
});
test("same-source duplicate guards remain authoritative even with an override", async () => {
  getDb()
    .insert(schema.downloadQueue)
    .values({ source: "nhentai", galleryId: "2", status: "completed" })
    .run();
  assert.equal(
    (
      await post("/downloads", {
        source: "nhentai",
        galleryId: "2",
        allowDuplicate: true,
      })
    ).status,
    409
  );
  assert.equal(queued, 0);
});
test("merge API reviews duplicate downloads before queueing and persists per-gallery approval", async () => {
  setDoujinFeatures(true);
  owned("hitomi");
  const plan = {
    source: "nhentai",
    galleryId: "2",
    title: "Incoming",
    chapter: "1",
  };
  const body = { type: "merge-series", seriesId: 50, downloads: [plan] };
  assert.equal((await post("/jobs", body)).status, 409);
  assert.equal(queued, 0);
  assert.equal(
    (
      await post("/jobs", {
        ...body,
        downloads: [{ ...plan, allowDuplicate: true }],
      })
    ).status,
    202
  );
  assert.equal(queued, 1);
  assert.equal(
    (
      await post("/jobs", {
        ...body,
        downloads: [{ ...plan, allowDuplicate: "true" }],
      })
    ).status,
    400
  );
});
test("merge execution rechecks duplicates discovered after queueing before starting images", async () => {
  owned("hitomi");
  const targetDir = path.join(dataDir, "dup-merge-target");
  fs.mkdirSync(targetDir, { recursive: true });
  const merge = createProtectedMerge({
    kavita: {
      connectionKey: () => "https://dup.test",
      current: () => ({
        connectionKey: "https://dup.test",
        getLibraries: async () => [
          kavitaLibrary({
            id: 7,
            name: "Lib",
            path: dataDir,
            paths: [dataDir],
          }),
        ],
        getSeries: async () => [
          kavitaSeries({
            id: 50,
            libraryId: 7,
            name: "Target",
            folderPath: targetDir,
          }),
        ],
        getSeriesById: async () =>
          kavitaSeries({
            id: 50,
            libraryId: 7,
            name: "Target",
            folderPath: targetDir,
          }),
        getChaptersBySeries: async () => [],
        scanLibrary: async () => {},
        scanSeries: async () => {},
        deleteSeries: async () => {},
        updateSeriesMetadata: async () => {},
        isTaskRunning: async () => false,
        getSeriesDto: async () => ({
          id: 50,
          libraryId: 7,
          name: "Target",
          folderPath: targetDir,
        }),
        // The merge reads only the series id from this payload.
        getSeriesMetadata: async () =>
          ({ seriesId: 50 }) as KavitaSeriesMetadataDto,
        getServerInfo: async () => {
          throw new Error("Duplicate merges must not read cover history");
        },
        getSeriesCoverForHistory: async () => {
          throw new Error("Duplicate merges must not read cover history");
        },
        getVolumeCoverForHistory: async () => {
          throw new Error("Duplicate merges must not read cover history");
        },
        getVolumeForCoverHistory: async () => {
          throw new Error("Duplicate merges must not read cover history");
        },
      }),
    },
    covers: {
      repairMissingCoverWithinLock: async () => {
        throw new Error("Duplicate merges must not repair covers");
      },
    },
    settings: {
      getDownloaderPaths: () => ({
        downloadDirectory: dataDir,
        libraryPathMappings: [],
      }),
    },
    downloads: {
      get: (id) => downloadQueue.get(id),
      findActive: (s, g) => downloadQueue.findActive(s, g),
      findCompleted: (s, g) => downloadQueue.findCompleted(s, g),
      hasPendingRetry: (id) => downloadQueue.hasPendingRetry(id),
      isRunning: (id) => downloadQueue.isRunning(id),
      enqueueForMerge: (p) =>
        downloadQueue.enqueue(
          p.source,
          p.galleryId,
          p.title,
          "cbz",
          undefined,
          p.chapter,
          0,
          p.mergeJobId,
          p.url
        ),
      retry: (id) => downloadQueue.retry(id),
      cancel: (id) => downloadQueue.cancel(id),
      cancelByMergeJob: () => {},
      attachToMergeJob: () => {},
      reassignMergeJob: () => {},
      markOutputPublished: () => {},
      subscribe: (l) => downloadQueue.subscribe((t) => l(t)),
      subscribeRemovals: (l) => downloadQueue.subscribeRemovals(l),
    },
    jobs: {
      get: (id) => jobQueue.get(id),
      enqueueMergeJob: (cmd, state) =>
        jobQueue.enqueue("merge-series", cmd, state),
      setProgress: (id, c, t) => jobQueue.setProgress(id, c, t),
      isCancelRequested: (id) => jobQueue.isCancelRequested(id),
      updateContext: (id, ctx) => {
        jobQueue.updateContext(id, ctx);
      },
      invalidateContextCache: (ids) => jobQueue.invalidateContextCache(ids),
      log: (id, level, message) => jobQueue.log(id, level, message),
    },
    libraryIndex: {
      checkDownloadDuplicates: async (plans, sourceFiles) => {
        const check = await findDuplicateReports(
          await prepareDuplicateCheck(plans),
          sourceFiles
        );
        return new Set(
          check.reports
            .filter((r) => r.matches.length)
            .map((r) => `${r.source}:${r.galleryId}`)
        );
      },
    },
  });
  await assert.rejects(
    merge.executeMergeJob(
      {
        id: 1,
        type: "merge-series",
        payload: {
          seriesId: 50,
          downloads: [
            {
              source: "nhentai",
              galleryId: "2",
              title: "Incoming",
              chapter: "1",
            },
          ],
        },
        status: "running",
        progressCurrent: 0,
        progressTotal: 0,
        result: null,
        errorMessage: null,
        createdAt: "",
        startedAt: "",
        finishedAt: null,
        dismissedAt: null,
      },
      () => {}
    ),
    /Possible duplicate/
  );
  assert.equal(queued, 0);
});
test("duplicate API validates size and providers without fetching galleries", async () => {
  assert.equal(
    (await post("/downloads/duplicates", { items: [] })).status,
    400
  );
  assert.equal(
    (
      await post("/downloads/duplicates", {
        items: [{ source: "unknown", galleryId: "1" }],
      })
    ).status,
    400
  );
  assert.equal(
    (
      await post("/downloads/duplicates", {
        items: Array.from({ length: 101 }, () => ({
          source: "hitomi",
          galleryId: "1",
        })),
      })
    ).status,
    400
  );
});

test("a worker can reuse full preflight resolution after 19 minutes in the queue", async (t) => {
  let calls = 0;
  doujinProviders.hitomi = {
    ...originalProviders.hitomi,
    getGallery: async (id) => {
      calls++;
      return gallery("hitomi", id);
    },
  };
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await prepareDuplicateCheck([{ source: "hitomi", galleryId: "cache" }]);
  t.mock.timers.tick(19 * 60_000);
  await resolveDuplicateGallery("hitomi", "cache", true);
  assert.equal(calls, 1);
});
test("expired metadata is refreshed rather than supplying stale CDN URLs", async (t) => {
  let calls = 0;
  doujinProviders.hitomi = {
    ...originalProviders.hitomi,
    getGallery: async (id) => {
      calls++;
      return gallery("hitomi", id);
    },
  };
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  await resolveDuplicateGallery("hitomi", "expired");
  t.mock.timers.tick(21 * 60_000);
  await resolveDuplicateGallery("hitomi", "expired", true);
  assert.equal(calls, 2);
});

test("normal library browsing supplies persistent local roots without querying Kavita during download", async () => {
  const file = archive("FromLibrary.cbz");
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: path.join(folder, "Downloads"),
  });
  setKavitaConnection({
    baseUrl: "https://offline-kavita.invalid",
    apiKey: "fixture",
  });
  rememberDuplicateLibraryRoots([
    kavitaLibrary({ id: 1, name: "Fixture", paths: [folder] }),
  ]);
  const matches = (
    await findDuplicateReports(
      await prepareDuplicateCheck([{ source: "nhentai", galleryId: "2" }])
    )
  ).reports[0].matches;
  assert.equal(matches[0].path, file);
  setKavitaConnection({
    baseUrl: "https://another-kavita.invalid",
    apiKey: "fixture",
  });
  const other = await findDuplicateReports(
    await prepareDuplicateCheck([{ source: "nhentai", galleryId: "2" }])
  );
  assert.equal(other.reports[0].matches.length, 0);
  assert.ok(
    other.warnings.some((warning) => warning.includes("not indexed yet"))
  );
});

test("enqueue verifies a download published while another candidate is being probed", async (t) => {
  const first = archive("First.cbz");
  const items = [gallery("nhentai", "2")];
  await scanLibraryArchives();
  const access = fs.promises.access;
  const second = archive("Second.cbz");
  t.mock.method(fs.promises, "access", async (file: string) => {
    if (file === first) await noteDownloadedArchive(second, gallery("hitomi"));
    return access(file);
  });
  const checked = await withDuplicateChecker([items], (check) => check(items));
  assert.deepEqual(
    checked.reports[0].matches.map((match) => match.path),
    [first, second]
  );
});

test("a shared batch checker sees each enqueued item exactly like a fresh per-item check", async () => {
  const [first, second] = await prepareDuplicateCheck([
    { source: "hitomi", galleryId: "1" },
    { source: "nhentai", galleryId: "2" },
  ]);
  const { id, shared } = await withDuplicateChecker(
    [[first], [second]],
    (check) => {
      assert.equal(check([first]).reports[0].matches.length, 0);
      const taskId = downloadQueue.enqueue("hitomi", "1", first.title);
      return { id: taskId, shared: check([second]) };
    }
  );
  assert.deepEqual(shared, await findDuplicateReports([second]));
  assert.equal(shared.reports[0].matches[0].taskId, id);
  assert.equal(shared.reports[0].matches[0].status, "queued");
});

const keys = () =>
  getDb()
    .select({ key: schema.keyValueStore.key })
    .from(schema.keyValueStore)
    .all()
    .map((row) => row.key);

test("library scans prune identities for deleted archives and untracked galleries", async () => {
  const kept = archive("Kept.cbz");
  const removed = archive("Removed.cbz");
  await prepareDuplicateCheck([{ source: "nhentai", galleryId: "2" }]);
  assert.ok(keys().includes(`duplicate-file:${removed}`));
  fs.unlinkSync(removed);
  for (const id of ["orphan", "tracked"])
    getDb()
      .insert(schema.keyValueStore)
      .values({
        key: `duplicate-gallery:hitomi:${id}`,
        valueJson: JSON.stringify({
          source: "hitomi",
          galleryId: id,
          title: "Another Work",
          artists: ["Sample Artist"],
        }),
      })
      .run();
  recordGalleryTags(
    "hitomi",
    gallery("hitomi", "tracked", { title: "Another Work" })
  );
  await prepareDuplicateCheck([{ source: "nhentai", galleryId: "2" }], true);
  const keysAfter = keys();
  assert.ok(keysAfter.includes(`duplicate-file:${kept}`));
  assert.ok(!keysAfter.includes(`duplicate-file:${removed}`));
  assert.ok(
    !keysAfter.includes("duplicate-gallery:hitomi:orphan"),
    "untracked preview identities are pruned"
  );
  assert.ok(keysAfter.includes("duplicate-gallery:hitomi:tracked"));
  assert.ok(
    keysAfter.includes("duplicate-gallery:nhentai:2"),
    "an identity recorded for the pending enqueue survives"
  );
});

test("checks match a fresh read after gallery tags are recorded and ownership is marked between checks", async () => {
  recordGalleryTags("hitomi", gallery("hitomi", "10", { title: "Older Work" }));
  recordGalleryIdentity(gallery("hitomi", "12"));
  const [incoming] = await prepareDuplicateCheck([
    { source: "nhentai", galleryId: "2" },
  ]);
  assert.equal(
    (await findDuplicateReports([incoming])).reports[0].matches.length,
    0
  );
  // A re-recorded profile with a matching title, a new downloaded gallery,
  // and ownership of a gallery that had only been previewed.
  recordGalleryTags("hitomi", gallery("hitomi", "10"));
  recordGalleryTags("hitomi", gallery("hitomi", "11"));
  recordGalleryTags("hitomi", gallery("hitomi", "12"));
  const recorded = await findDuplicateReports([incoming]);
  assert.deepEqual(
    recorded.reports[0].matches.map((match) => [match.galleryId, match.status]),
    [
      ["12", "Owned"],
      ["10", "Owned"],
      ["11", "Owned"],
    ]
  );
  const ownedLookup = await lookupLibraryMatches([gallery("hitomi", "11")]);
  assert.equal(ownedLookup.reports[0].matches[0].status, "Owned");
  assert.equal(ownedLookup.reports[0].matches[0].confirmed, true);
  // Changing an owned profile away from the work drops it from the next check.
  recordGalleryTags("hitomi", gallery("hitomi", "11", { title: "Renamed" }));
  const renamed = await findDuplicateReports([incoming]);
  assert.deepEqual(
    renamed.reports[0].matches.map((match) => match.galleryId),
    ["12", "10"]
  );
  const ownedAfterRename = await lookupLibraryMatches([
    gallery("hitomi", "11"),
  ]);
  closeDb();
  assert.deepEqual(await findDuplicateReports([incoming]), renamed);
  assert.deepEqual(
    await lookupLibraryMatches([gallery("hitomi", "11")]),
    ownedAfterRename
  );
});

test("checks after the database is reopened match a fresh read", async () => {
  recordGalleryTags("hitomi", gallery("hitomi", "10"));
  const [incoming] = await prepareDuplicateCheck([
    { source: "nhentai", galleryId: "2" },
  ]);
  assert.equal(
    (await findDuplicateReports([incoming])).reports[0].matches.length,
    1
  );
  // Rows written while the database is reopened, as legacy migration does.
  closeDb();
  getDb().delete(schema.galleryTags).run();
  getDb().delete(schema.ownedGalleries).run();
  getDb()
    .insert(schema.ownedGalleries)
    .values({ source: "hitomi", galleryId: "20" })
    .run();
  getDb()
    .insert(schema.galleryTags)
    .values({
      source: "hitomi",
      galleryId: "20",
      title: "The Lantern Keeper",
      artistsJson: '["Sample Artist"]',
      language: "English",
    })
    .run();
  const reopened = await findDuplicateReports([incoming]);
  assert.deepEqual(
    reopened.reports[0].matches.map((match) => [match.galleryId, match.status]),
    [["20", "Owned"]]
  );
  closeDb();
  assert.deepEqual(await findDuplicateReports([incoming]), reopened);
});

test("active download tasks are reflected in every check", async () => {
  recordGalleryTags("hitomi", gallery("hitomi", "10", { title: "Older Work" }));
  recordGalleryIdentity(gallery("hitomi", "1"));
  const [incoming] = await prepareDuplicateCheck([
    { source: "nhentai", galleryId: "2" },
  ]);
  assert.equal(
    (await findDuplicateReports([incoming])).reports[0].matches.length,
    0
  );
  const id = Number(
    getDb()
      .insert(schema.downloadQueue)
      .values({ source: "hitomi", galleryId: "1", status: "queued" })
      .run().lastInsertRowid
  );
  const queuedMatch = (await findDuplicateReports([incoming])).reports[0]
    .matches;
  assert.deepEqual(
    queuedMatch.map((match) => [match.galleryId, match.status, match.taskId]),
    [["1", "queued", id]]
  );
  getDb()
    .update(schema.downloadQueue)
    .set({ status: "downloading" })
    .where(eq(schema.downloadQueue.id, id))
    .run();
  assert.equal(
    (await findDuplicateReports([incoming])).reports[0].matches[0].status,
    "downloading"
  );
  getDb()
    .update(schema.downloadQueue)
    .set({ status: "failed" })
    .where(eq(schema.downloadQueue.id, id))
    .run();
  assert.equal(
    (await findDuplicateReports([incoming])).reports[0].matches.length,
    0
  );
});

test("queue phase changes, removal, and completed history clearing match a fresh database read", async () => {
  recordGalleryIdentity(gallery("hitomi", "1"));
  const [incoming] = await prepareDuplicateCheck([
    { source: "nhentai", galleryId: "2" },
  ]);
  const [completedTask, queuedTask] = getDb()
    .insert(schema.downloadQueue)
    .values([
      {
        source: "hitomi",
        galleryId: "1",
        status: "completed",
        outputPath: path.join(folder, "Old.cbz"),
      },
      { source: "hitomi", galleryId: "1", status: "queued" },
    ])
    .returning()
    .all();
  const readMatches = async () => ({
    reports: await findDuplicateReports([incoming]),
    badges: await lookupLibraryMatches([incoming]),
  });
  const expectFresh = async (taskId?: number, phase?: string) => {
    const warm = await readMatches();
    for (const report of [warm.reports, warm.badges]) {
      assert.deepEqual(
        report.reports[0].matches.map((match) => [match.taskId, match.status]),
        taskId === undefined ? [] : [[taskId, phase]]
      );
    }
    closeDb();
    assert.deepEqual(await readMatches(), warm);
  };

  await expectFresh(queuedTask.id, "queued");
  assert.ok(downloadQueue.pause(queuedTask.id));
  await expectFresh(queuedTask.id, "paused");
  assert.ok(downloadQueue.cancel(queuedTask.id));
  await expectFresh(completedTask.id, "completed");
  assert.ok(downloadQueue.remove(queuedTask.id));
  await expectFresh(completedTask.id, "completed");
  assert.equal(downloadQueue.clearCompleted(), 1);
  await expectFresh();
});
