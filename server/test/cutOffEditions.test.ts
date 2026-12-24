/**
 * Earlier downloads whose censorship tag was cut off: what one background pass
 * finds, asks and restores, observed through the Better editions list and
 * Home's count.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { sql } from "drizzle-orm";
import type { DoujinSource } from "../src/contracts/doujin.js";
import {
  ImagesGoneError,
  type DoujinSearchResult,
} from "../src/downloader/types.js";
import { readJson } from "./helpers/json.js";
import { scannedChapters } from "./helpers/kavita.js";
import { until } from "./helpers/waiting.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-cut-off-tags-"));
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const { runBetterEditionSearch, seriesScope } =
  await import("../src/services/betterEditionSearch.js");
const {
  findBetterEditions,
  invalidateDuplicateLibrary,
  lookupLibraryMatches,
  rememberDuplicateLibraryRoots,
  searchResultIdentity,
} = await import("../src/services/galleryDuplicates.js");
const {
  cutOffEditionTiming,
  forgetEditionFailures,
  restoreCutOffEditions,
  startCutOffEditions,
} = await import("../src/services/cutOffEditions.js");
const { recordGalleryTags } =
  await import("../src/services/recommendations.js");
const {
  setDoujinFeatures,
  setDownloaderSettings,
  setKavitaConnection,
  DEFAULT_DOWNLOADER,
} = await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { api } = await import("../src/routes/api.js");
initDb();

const SERIES_ID = 42;
const originalProviders = { ...doujinProviders };
const originalFetch = globalThis.fetch;
let seriesDir = "";
/** What each stand-in answers a search with. */
let results: Partial<Record<DoujinSource, DoujinSearchResult[]>>;
/** The full tag list each stand-in has of a gallery (`<source>:<id>`); a missing one is gone. */
let sourceTags: Record<string, string[] | Error>;
/** The galleries asked for, in order. */
let asked: string[];

/** This many tags that say nothing about censorship. */
const plainTags = (count: number) =>
  Array.from({ length: count }, (_, index) => `tag ${index + 1}`);

interface ArchiveFields {
  title?: string;
  tags?: string[];
  web?: string;
}
const hitomiPage = (id: string) => `https://hitomi.la/galleries/${id}.html`;

/** A real archive as an earlier version wrote it: at most 40 tags. */
function archive(name: string, fields: ArchiveFields = {}): string {
  const { title = "Quiet Harbour", tags = plainTags(40), web = "" } = fields;
  const file = path.join(seriesDir, name);
  fs.writeFileSync(
    file,
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          `<ComicInfo><Title>${title}</Title><Artist>Sample Artist</Artist><Tags>${tags.join(", ")}</Tags><LanguageISO>en</LanguageISO><Web>${web}</Web></ComicInfo>`
        ),
      },
      ...Array.from({ length: 20 }, (_, index) => ({
        name: `${index + 1}.jpg`,
        data: Buffer.from("image"),
      })),
    ])
  );
  invalidateDuplicateLibrary();
  return file;
}

/** An uncensored upload of a work, which a search finds. */
const uncensoredUpload = (
  galleryId: string,
  title = "Quiet Harbour"
): DoujinSearchResult => ({
  source: "hitomi",
  galleryId,
  title: `${title} [Uncensored]`,
  artists: ["Sample Artist"],
  language: "english",
  pageCount: 20,
  tags: [],
});

const search = () =>
  runBetterEditionSearch({ scope: seriesScope(SERIES_ID), log: () => {} });

/** The finds listed, by gallery ID, and Home's count, which must agree. */
async function waiting(): Promise<string[]> {
  const page: { items: { galleryId: string }[] } = await readJson(
    await api.request("/doujin/better-editions")
  );
  const { count } = await readJson(
    await api.request("/doujin/better-editions/count")
  );
  assert.equal(count, page.items.length, "Home's count agrees with the list");
  return page.items.map((item) => item.galleryId).toSorted();
}

/** Start H-Tosho again on the same database. */
function restart() {
  closeDb();
  initDb();
  forgetEditionFailures();
  invalidateDuplicateLibrary();
}

beforeEach(() => {
  for (const table of [
    schema.downloadQueue,
    schema.ownedGalleries,
    schema.galleryTags,
    schema.galleryEditions,
    schema.keyValueStore,
    schema.betterEditionFinds,
    schema.betterEditionSearched,
  ])
    getDb().delete(table).run();
  restart();
  const libraryRoot = fs.mkdtempSync(path.join(dataDir, "library-"));
  seriesDir = path.join(libraryRoot, "Sample Series");
  fs.mkdirSync(seriesDir);
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: fs.mkdtempSync(path.join(dataDir, "downloads-")),
  });
  setDoujinFeatures(true);
  rememberDuplicateLibraryRoots([
    {
      id: 1,
      name: "Doujinshi",
      monitor: true,
      mediaFormat: "manga",
      paths: [libraryRoot],
    },
  ]);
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
  cutOffEditionTiming.gapMs = 0;
  results = {};
  sourceTags = {};
  asked = [];
  for (const source of ["hitomi", "nhentai", "ehentai"] as const)
    doujinProviders[source] = {
      ...originalProviders[source],
      getSmallPages: undefined,
      async getGallery() {
        throw new Error("No gallery is resolved for its tags");
      },
      async getGalleryTags(galleryId) {
        const key = `${source}:${galleryId}`;
        asked.push(key);
        const tags = sourceTags[key] ?? new ImagesGoneError("gone");
        if (tags instanceof Error) throw tags;
        return tags;
      },
      async searchPage(_query, offset, limit) {
        const all = results[source] ?? [];
        return { items: all.slice(offset, offset + limit), total: all.length };
      },
    };
});
afterEach(() => {
  Object.assign(doujinProviders, originalProviders);
  globalThis.fetch = originalFetch;
});
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("a find leaves the list and Home's count once its copy's source states uncensored after the 40th tag", async () => {
  const file = archive("harbour.cbz", { web: hitomiPage("100") });
  const before = fs.readFileSync(file);
  results.hitomi = [uncensoredUpload("901")];
  await search();
  assert.deepEqual(await waiting(), ["901"]);
  sourceTags["hitomi:100"] = [...plainTags(45), "uncensored"];

  await restoreCutOffEditions();

  assert.deepEqual(asked, ["hitomi:100"]);
  assert.deepEqual(await waiting(), []);
  assert.deepEqual(fs.readFileSync(file), before, "the archive is untouched");
});

/** Why H-Tosho calls an uncensored upload of the work a Better Edition of the copy, or nothing when it doesn't. */
async function betterEditionReasons(title?: string): Promise<string[]> {
  const upload = searchResultIdentity(uncensoredUpload("901", title));
  const { reports } = await lookupLibraryMatches([upload]);
  return reports[0].matches
    .filter((match) => match.betterEdition)
    .flatMap((match) => match.reasons);
}
/** Whether an upload of the work is offered as a Better Edition. */
const isOffered = async (title?: string) =>
  (
    await findBetterEditions([
      searchResultIdentity(uncensoredUpload("901", title)),
    ])
  ).size > 0;

/** A download as an earlier version recorded it. */
function recordedDownload(
  source: DoujinSource,
  galleryId: string,
  { title = "Quiet Harbour", tags = plainTags(40), outputPath = "" } = {}
) {
  const db = getDb();
  db.insert(schema.galleryTags)
    .values({
      source,
      galleryId,
      title,
      tagsJson: JSON.stringify(tags.map((name) => ({ name, ns: null }))),
      artistsJson: JSON.stringify(["Sample Artist"]),
      language: "english",
    })
    .run();
  db.insert(schema.ownedGalleries).values({ source, galleryId }).run();
  db.insert(schema.downloadQueue)
    .values({ source, galleryId, title, status: "completed", outputPath })
    .run();
  restart();
}
/** The galleries one source was asked for. */
const askedOf = (source: DoujinSource) =>
  asked.filter((key) => key.startsWith(`${source}:`));
const recordedRows = () => getDb().select().from(schema.galleryTags).all();

/** Leave the scanned archives as the version before stored them. */
function asStoredBefore() {
  getDb().run(
    sql`UPDATE key_value_store SET value_json = json_remove(value_json, '$.cutOffFrom') WHERE key LIKE 'duplicate-file:%'`
  );
  closeDb();
  initDb();
}
const uncensored = [...plainTags(45), "uncensored"];

test("a tag that states a censored edition is restored in the same way", async () => {
  archive("harbour.cbz", { web: "https://nhentai.net/g/100/" });
  assert.ok(
    (await betterEditionReasons()).includes(
      "Your copy is not marked uncensored"
    )
  );
  sourceTags["nhentai:100"] = [...plainTags(45), "mosaic censorship"];

  await restoreCutOffEditions();

  assert.ok(
    (await betterEditionReasons()).includes("Your copy is the censored edition")
  );
});

test("a restored edition survives a restart and a new scan of the archive, and is not asked for again", async () => {
  const file = archive("harbour.cbz", { web: hitomiPage("100") });
  assert.equal(await isOffered(), true);
  sourceTags["hitomi:100"] = uncensored;
  await restoreCutOffEditions();
  assert.equal(await isOffered(), false);

  restart();
  assert.equal(await isOffered(), false);

  // Changed on disk, so the scan reads it again.
  fs.utimesSync(file, new Date(), new Date(Date.now() + 60_000));
  restart();
  assert.equal(await isOffered(), false);
  await restoreCutOffEditions();
  assert.deepEqual(asked, ["hitomi:100"]);
});

test("an archive that replaces another at its path does not inherit the edition", async () => {
  const name = "Quiet Harbour [hitomi-100].cbz";
  recordedDownload("hitomi", "100", { outputPath: path.join(seriesDir, name) });
  archive(name, { web: hitomiPage("100") });
  assert.equal(await isOffered(), true);
  sourceTags["hitomi:100"] = uncensored;
  await restoreCutOffEditions();
  assert.equal(await isOffered(), false);

  // Another gallery, by its own link.
  archive(name, { title: "Meadow Song", web: hitomiPage("200") });
  assert.equal(await isOffered("Meadow Song"), true);
  // Another one that names no gallery: only the file name is still the old one's.
  archive(name, {
    title: "Winter Garden",
    tags: plainTags(60).slice(20),
  });
  assert.equal(await isOffered("Winter Garden"), true);
  await restoreCutOffEditions();
  assert.equal(await isOffered("Winter Garden"), true);
});

test("only copies that may have lost the tag are checked", async () => {
  archive("tagged.cbz", {
    title: "Work One",
    tags: ["censored", ...plainTags(39)],
    web: hitomiPage("1"),
  });
  archive("labelled.cbz", {
    title: "Work Two [Decensored]",
    web: hitomiPage("2"),
  });
  archive("few.cbz", {
    title: "Work Three",
    tags: plainTags(39),
    web: hitomiPage("3"),
  });
  archive("ehentai.cbz", {
    title: "Work Four",
    web: "https://e-hentai.org/g/4/0123456789/",
  });
  archive("unknown.cbz", { title: "Work Five" });
  recordedDownload("hitomi", "6", {
    title: "Work Six",
    tags: [...plainTags(40), "uncensored"],
  });
  recordedDownload("hitomi", "7", { title: "Work Seven [Uncensored]" });
  recordedDownload("nhentai", "8", {
    title: "Work Eight",
    tags: plainTags(39),
  });
  recordedDownload("ehentai", "9-0123456789", { title: "Work Nine" });
  // The user marked this copy; its record never states an edition.
  archive("marked.cbz", {
    title: "Work Ten",
    tags: ["uncensored"],
    web: hitomiPage("10"),
  });
  recordedDownload("hitomi", "10", { title: "Work Ten" });
  await isOffered();

  await restoreCutOffEditions();

  assert.deepEqual(asked, []);
});

test("a gallery that is gone or states no edition is not asked for again, also after a restart", async () => {
  archive("gone.cbz", { title: "Work One", web: hitomiPage("1") });
  archive("plain.cbz", { title: "Work Two", web: hitomiPage("2") });
  archive("both.cbz", { title: "Work Three", web: hitomiPage("3") });
  sourceTags["hitomi:2"] = plainTags(60);
  sourceTags["hitomi:3"] = [...uncensored, "censored"];
  await isOffered();

  await restoreCutOffEditions();
  await restoreCutOffEditions();
  restart();
  await isOffered();
  await restoreCutOffEditions();

  assert.deepEqual(asked.toSorted(), ["hitomi:1", "hitomi:2", "hitomi:3"]);
  assert.equal(await isOffered("Work Two"), true);
});

test("an outage stops the source for that pass, leaves the other source alone, and is retried later", async () => {
  archive("one.cbz", { title: "Work One", web: hitomiPage("1") });
  archive("two.cbz", { title: "Work Two", web: hitomiPage("2") });
  archive("three.cbz", {
    title: "Work Three",
    web: "https://nhentai.net/g/3/",
  });
  sourceTags = {
    "hitomi:1": new Error("HTTP 503"),
    "hitomi:2": new Error("HTTP 503"),
    "nhentai:3": uncensored,
  };
  await isOffered();

  await restoreCutOffEditions();
  assert.equal(askedOf("hitomi").length, 1);
  assert.deepEqual(askedOf("nhentai"), ["nhentai:3"]);
  assert.equal(await isOffered("Work Three"), false);
  // The next pass leaves the one that failed for later and goes on.
  await restoreCutOffEditions();
  await restoreCutOffEditions();
  assert.deepEqual(askedOf("hitomi").toSorted(), ["hitomi:1", "hitomi:2"]);

  sourceTags["hitomi:1"] = uncensored;
  sourceTags["hitomi:2"] = uncensored;
  forgetEditionFailures();
  await restoreCutOffEditions();
  assert.equal(await isOffered("Work One"), false);
  assert.equal(await isOffered("Work Two"), false);
});

test("a pass asks a source for one gallery at a time and leaves the rest to the next", async () => {
  for (let id = 1; id <= 30; id++)
    archive(`${id}.cbz`, {
      title: `Work Number ${id}`,
      web: hitomiPage(`${id}`),
    });
  await isOffered();
  let underway = 0;
  let most = 0;
  const { getGalleryTags } = doujinProviders.hitomi;
  doujinProviders.hitomi.getGalleryTags = async (galleryId, signal) => {
    most = Math.max(most, ++underway);
    await new Promise((resolve) => setImmediate(resolve));
    underway--;
    return getGalleryTags!(galleryId, signal);
  };

  await restoreCutOffEditions();
  assert.equal(asked.length, 25);
  await restoreCutOffEditions();
  assert.equal(new Set(asked).size, 30);
  assert.equal(asked.length, 30);
  assert.equal(most, 1);
});

test("a download with no archive in the library is restored from its record, which keeps its tags", async () => {
  recordedDownload("nhentai", "100");
  assert.equal(await isOffered(), true);
  sourceTags["nhentai:100"] = uncensored;
  const before = recordedRows();

  await restoreCutOffEditions();

  assert.equal(await isOffered(), false);
  restart();
  assert.equal(await isOffered(), false);
  assert.deepEqual(
    recordedRows(),
    before,
    "recommendations read what they read before"
  );
});

test("an archive that names no gallery is known by the download saved there", async () => {
  recordedDownload("hitomi", "100", {
    outputPath: path.join(seriesDir, "harbour.cbz"),
  });
  archive("harbour.cbz");
  assert.equal(await isOffered(), true);
  sourceTags["hitomi:100"] = uncensored;

  await restoreCutOffEditions();

  assert.equal(await isOffered(), false);
});

test("an archive counts the tags its download held when ComicInfo lists some of them once", async () => {
  // "glasses" and "stockings" for both female and male.
  const tags = [...plainTags(36), "glasses", "stockings"];
  recordedDownload("hitomi", "100", {
    tags: [...tags, "glasses", "stockings"],
  });
  archive("harbour.cbz", { tags, web: hitomiPage("100") });
  results.hitomi = [uncensoredUpload("901")];
  await search();
  assert.deepEqual(await waiting(), ["901"]);
  sourceTags["hitomi:100"] = uncensored;

  await restoreCutOffEditions();

  assert.deepEqual(await waiting(), []);
});

test("archives scanned before the update are checked without a new scan", async () => {
  archive("harbour.cbz", { web: hitomiPage("100") });
  assert.equal(await isOffered(), true);
  asStoredBefore();
  sourceTags["hitomi:100"] = uncensored;

  await restoreCutOffEditions();

  assert.deepEqual(asked, ["hitomi:100"]);
  assert.equal(await isOffered(), false);
});

test("a gallery downloaded now is not checked, and restores an older copy of it", async () => {
  archive("harbour.cbz", { web: hitomiPage("100") });
  archive("meadow.cbz", { title: "Meadow Song", web: hitomiPage("200") });
  assert.equal(await isOffered(), true);
  for (const [galleryId, tags] of [
    ["100", [...plainTags(40), "uncensored"]],
    ["200", plainTags(40)],
  ] as const)
    recordGalleryTags("hitomi", {
      source: "hitomi",
      galleryId,
      title: "Another Title",
      artists: ["Sample Artist"],
      tags: [...tags],
      pages: [],
    });

  assert.equal(await isOffered(), false);
  await restoreCutOffEditions();
  assert.deepEqual(asked, []);
});

test("a find with another title leaves the list once the copy it improves on is known to be uncensored", async () => {
  archive("harbour.cbz", { web: hitomiPage("100") });
  results.hitomi = [uncensoredUpload("901")];
  await search();
  // As a search that matched the covers stores it.
  getDb().update(schema.betterEditionFinds).set({ title: "Umi no Uta" }).run();
  invalidateDuplicateLibrary();
  assert.deepEqual(await waiting(), ["901"]);
  sourceTags["hitomi:100"] = uncensored;

  await restoreCutOffEditions();

  assert.deepEqual(await waiting(), []);
});

test("nothing is asked while the doujinshi features are off", async () => {
  archive("harbour.cbz", { web: hitomiPage("100") });
  await isOffered();
  setDoujinFeatures(false);

  await restoreCutOffEditions();

  assert.deepEqual(asked, []);
});

test("stopping ends the pass under way before its next request", async () => {
  for (const id of ["1", "2"])
    archive(`${id}.cbz`, { title: `Work Number ${id}`, web: hitomiPage(id) });
  await isOffered();
  cutOffEditionTiming.gapMs = 60_000;
  const stopped = new AbortController();
  const pass = restoreCutOffEditions(stopped.signal);
  await until(() => asked.length === 1, "the first request");

  stopped.abort();

  await assert.rejects(pass);
  assert.equal(asked.length, 1);
});

test("an earlier archive that can't be read for now is looked at again later", async (t) => {
  const file = archive("harbour.cbz", { web: hitomiPage("100") });
  await isOffered();
  asStoredBefore();
  sourceTags["hitomi:100"] = uncensored;
  // Its share is not mounted.
  fs.renameSync(file, `${file}.away`);
  await restoreCutOffEditions();
  fs.renameSync(`${file}.away`, file);
  await restoreCutOffEditions();
  assert.deepEqual(asked, [], "not tried again at once");

  const later = Date.now() + 2 * 60 * 60_000;
  t.mock.method(Date, "now", () => later);
  await restoreCutOffEditions();

  assert.deepEqual(asked, ["hitomi:100"]);
});

test("once started, passes follow each other until they are stopped", async () => {
  archive("one.cbz", { title: "Work One", web: hitomiPage("1") });
  await isOffered();
  const { startMs, intervalMs } = cutOffEditionTiming;
  Object.assign(cutOffEditionTiming, { startMs: 0, intervalMs: 5 });
  const stop = startCutOffEditions();
  try {
    await until(() => asked.length === 1, "the first pass");
    archive("two.cbz", { title: "Work Two", web: hitomiPage("2") });
    await isOffered();
    await until(() => asked.length === 2, "a later pass");
  } finally {
    stop();
    Object.assign(cutOffEditionTiming, { startMs, intervalMs });
  }
  archive("three.cbz", { title: "Work Three", web: hitomiPage("3") });
  await isOffered();
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(asked, ["hitomi:1", "hitomi:2"]);
});

test("a restored edition survives edits to the archive's tags", async () => {
  archive("harbour.cbz", { web: hitomiPage("100") });
  await isOffered();
  sourceTags["hitomi:100"] = uncensored;
  await restoreCutOffEditions();

  archive("harbour.cbz", { tags: plainTags(3), web: hitomiPage("100") });

  assert.equal(await isOffered(), false);
});

test("an archive still counts as its download once the gallery's record holds the full list", async () => {
  // Named by its file only, or with a tag ComicInfo lists once.
  const tags = [...plainTags(38), "glasses"];
  archive("Quiet Harbour [hitomi-100].cbz");
  archive("meadow.cbz", {
    title: "Meadow Song",
    tags,
    web: hitomiPage("200"),
  });
  recordedDownload("hitomi", "100", {
    title: "Another Title",
    tags: [...plainTags(40), "uncensored"],
  });
  recordedDownload("hitomi", "200", {
    title: "Another Title",
    tags: [...tags, "glasses", "uncensored"],
  });
  assert.equal(await isOffered(), true);
  assert.equal(await isOffered("Meadow Song"), true);
  sourceTags["hitomi:100"] = uncensored;
  sourceTags["hitomi:200"] = uncensored;

  await restoreCutOffEditions();

  assert.equal(await isOffered(), false);
  assert.equal(await isOffered("Meadow Song"), false);
});
