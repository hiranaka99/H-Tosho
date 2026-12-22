import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { SeriesMetadata } from "../src/providers/types.js";
import { fakeKavita, scanJob, type FakeDetails } from "./helpers/scanKavita.js";

const dataDir = fs.mkdtempSync(path.join(tmpdir(), "htosho-kavita-locks-"));
process.env.HTOSHO_DATA_DIR = dataDir;
// The DB module reads HTOSHO_DATA_DIR at module initialization, so these test imports must follow the environment setup.
const { initDb } = await import("../src/db/index.js");
initDb();
const {
  DEFAULT_DOWNLOADER,
  setDownloaderSettings,
  setKavitaConnection,
  setProviderPriorities,
  setProviderSetting,
} = await import("../src/services/settings.js");
const { upsertMatch } = await import("../src/services/matchRecords.js");
const { removeSeriesMatch } = await import("../src/services/unmatch.js");
const { KavitaClient } = await import("../src/kavita/client.js");
const { getProvider } = await import("../src/providers/registry.js");
const { runJob } = await import("../src/jobs/executor.js");
const { kavitaScanTiming } = await import("../src/kavita/libraryOperations.js");
const { readComicInfo } = await import("../src/lib/cbz.js");
const { parseComicInfo } = await import("../src/downloader/comicinfo.js");
const { buildZip } = await import("../src/downloader/zip.js");
Object.assign(kavitaScanTiming, { pollMs: 1, graceMs: 2 });

const provider = getProvider("anilist")!;
const { search, getSeriesMetadata } = provider;
const originalFetch = globalThis.fetch;
/** What the Metadata Provider knows about the series' one, certain match. */
let provided: Partial<SeriesMetadata>;

beforeEach(() => {
  provided = {
    title: "Berserk",
    summary: "From the provider",
    language: "ja",
  };
  for (const id of ["anilist", "mangadex", "myanimelist"])
    setProviderSetting(id, { enabled: id === "anilist" });
  setProviderPriorities(["anilist"]);
  provider.search = async () => [
    {
      providerId: "anilist",
      providerSeriesId: "7",
      title: "Berserk",
      type: "MANGA",
    },
  ];
  provider.getSeriesMetadata = async (providerSeriesId) => ({
    providerId: "anilist",
    providerSeriesId,
    title: "Berserk",
    genres: [],
    tags: [],
    writers: [],
    artists: [],
    ...provided,
  });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.assign(provider, { search, getSeriesMetadata });
});

let servers = 0;
/** A Kavita whose library was empty when a scan first saw it, then got series 1. */
async function addSeries(
  details: FakeDetails,
  { name = "Berserk", folder }: { name?: string; folder?: string } = {}
) {
  const kavita = fakeKavita({ 1: [] }, undefined, {
    names: { 1: name },
    folder,
    details: { 1: details },
  });
  const baseUrl = `https://locks-${++servers}.test`;
  const connect = () => setKavitaConnection({ baseUrl, apiKey: "key" });
  globalThis.fetch = kavita.fetch;
  connect();
  await runJob(scanJob(), () => {});
  kavita.state.libraries = { 1: [1] };
  connect();
  return {
    baseUrl,
    state: kavita.state,
    writes: kavita.writes,
    /** What Kavita now holds for the series. */
    held: (): Record<string, unknown> => ({
      ...kavita.state.details[1].series,
      ...kavita.state.details[1].metadata,
    }),
    /** Run a Task: its result, and what it logged about kept fields. */
    async run(...job: Parameters<typeof scanJob>) {
      const logs: string[] = [];
      const result = await runJob(scanJob(...job), (level, message) => {
        if (/kept protected/i.test(message)) logs.push(`${level}: ${message}`);
      });
      return { result, logs };
    },
  };
}

/** Refuse every cover request, and collect the images Kavita was asked for. */
function refuseCovers(): string[] {
  const asked: string[] = [];
  const answer = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    if (!/\/Upload\/|provider\.test|-cover/.test(String(input)))
      return answer(input, init);
    if (init?.body) asked.push(JSON.parse(String(init.body)).url);
    return Response.json({}, { status: 400 });
  };
  return asked;
}

const LOCKED_SUMMARY = {
  metadata: { summary: "Written by hand", summaryLocked: true },
};

for (const [name, type, payload] of [
  ["the scheduled scan", "scan-new", {}],
  ["Refresh library", "scan-new", { libraryId: 1 }],
  ["Auto-match unmatched", "match-unmatched", { libraryId: 1 }],
  ["Matching the whole library", "match-library", { libraryId: 1 }],
  ["Matching the series", "match-series", { seriesId: 1 }],
] as const)
  test(`${name} keeps a summary locked in Kavita and applies the rest`, async () => {
    const kavita = await addSeries(LOCKED_SUMMARY);
    const { result, logs } = await kavita.run(type, payload);
    const { summary, summaryLocked, language } = kavita.held();
    assert.deepEqual(
      { summary, summaryLocked, language },
      { summary: "Written by hand", summaryLocked: true, language: "ja" }
    );
    // Even the first POST, which unlocks fields for writing, must keep this lock.
    for (const { url, body } of kavita.writes) {
      if (!url.endsWith("/Series/metadata")) continue;
      const { seriesMetadata } = body as {
        seriesMetadata: typeof LOCKED_SUMMARY.metadata;
      };
      assert.equal(seriesMetadata.summaryLocked, true);
      assert.equal(seriesMetadata.summary, "Written by hand");
    }
    assert.equal(result.matched, 1);
    assert.deepEqual(result.keptProtected, ["summary"]);
    assert.equal(result.warnings, undefined);
    assert.deepEqual(logs, ["info: Berserk: Kept protected: Description"]);
  });

test("every field that Kavita can lock is kept, and the lock stays on", async () => {
  const people = [{ id: 1, name: "Mine" }];
  const titles = [{ id: 1, title: "Mine" }];
  const locked = {
    series: { name: "Berserk", nameLocked: true, coverImageLocked: true },
    metadata: {
      ...LOCKED_SUMMARY.metadata,
      genres: titles,
      genresLocked: true,
      tags: titles,
      tagsLocked: true,
      writers: people,
      writerLocked: true,
      pencillers: people,
      pencillerLocked: true,
      releaseYear: 1990,
      releaseYearLocked: true,
      language: "en",
      languageLocked: true,
      publicationStatus: 1,
      publicationStatusLocked: true,
    },
  };
  provided = {
    ...provided,
    title: "BERSERK",
    genres: ["Theirs"],
    tags: ["Theirs"],
    writers: ["Theirs"],
    artists: ["Theirs"],
    year: 1989,
    status: "COMPLETED",
    url: "https://provider.test/7",
    coverUrl: "https://provider.test/cover.jpg",
  };
  const kavita = await addSeries(locked);
  const { result } = await kavita.run();
  const held = kavita.held();
  for (const [key, value] of Object.entries({
    ...locked.series,
    ...locked.metadata,
  }))
    assert.deepEqual(held[key], value, key);
  // Kavita has no lock for the link.
  assert.equal(held.webLinks, "https://provider.test/7");
  assert.equal(result.failed, 0);
  assert.deepEqual(result.keptProtected, [
    "title",
    "summary",
    "genres",
    "tags",
    "writers",
    "artists",
    "releaseDate",
    "language",
    "status",
    "cover",
  ]);
});

test("a title locked in Kavita is not written into CBZ files either", async () => {
  const folder = path.join(dataDir, "library");
  const file = path.join(folder, "1", "Chapter 1.cbz");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const name = "Berserk (Digital)";
  // The chosen language would replace the title even though the provider's default agrees.
  provided.title = name;
  provided.titlesByLanguage = { english: "Berserk" };
  fs.writeFileSync(
    file,
    buildZip([
      { name: "1.jpg", data: Buffer.from("page") },
      {
        name: "ComicInfo.xml",
        data: Buffer.from(`<ComicInfo><Series>${name}</Series></ComicInfo>`),
      },
    ])
  );
  const seriesInFile = async () =>
    parseComicInfo((await readComicInfo(file))!).fields.Series;
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: folder });
  const kavita = await addSeries(
    { series: { nameLocked: true } },
    { name, folder }
  );
  const { result } = await kavita.run();
  assert.equal(result.matched, 1);
  assert.deepEqual(result.keptProtected, ["title"]);
  assert.equal(await seriesInFile(), name);
  await kavita.run("sync-series", { seriesIds: [1] });
  assert.equal(await seriesInFile(), name);
});

const RETRIES: [string, ...Parameters<typeof scanJob>][] = [
  ["Retry sync", "sync-series", { seriesIds: [1] }],
  ["Auto-match unmatched", "match-unmatched", {}],
];
for (const [name, type, payload] of RETRIES) {
  test(`${name} keeps locked fields after an automatic apply that Kavita refused`, async () => {
    const kavita = await addSeries(LOCKED_SUMMARY);
    kavita.state.refuseWrites = true;
    assert.equal((await kavita.run()).result.failed, 1);
    kavita.state.refuseWrites = false;
    const { result } = await kavita.run(type, payload);
    assert.equal(kavita.held().summary, "Written by hand");
    assert.equal(kavita.held().language, "ja");
    assert.deepEqual(result.keptProtected, ["summary"]);
  });

  test(`${name} keeps locked fields after an automatic apply whose provider failed`, async () => {
    const kavita = await addSeries(LOCKED_SUMMARY);
    const { getSeriesMetadata: working } = provider;
    provider.getSeriesMetadata = async () => {
      throw new Error("Provider down");
    };
    assert.equal((await kavita.run()).result.failed, 1);
    provider.getSeriesMetadata = working;
    await kavita.run(type, payload);
    assert.equal(kavita.held().summary, "Written by hand");
    assert.equal(kavita.held().language, "ja");
  });

  test(`${name} after a partly failed automatic apply updates only what H-Tosho wrote`, async () => {
    // The metadata is written, and then the cover fails.
    provided.coverUrl = "https://provider.test/cover.jpg";
    const kavita = await addSeries(LOCKED_SUMMARY);
    refuseCovers();
    assert.equal((await kavita.run()).result.failed, 1);
    assert.equal(kavita.held().languageLocked, true);
    provided = { ...provided, coverUrl: undefined, language: "ko" };
    const { result } = await kavita.run(type, payload);
    assert.equal(kavita.held().summary, "Written by hand");
    assert.equal(kavita.held().language, "ko");
    assert.deepEqual(result.keptProtected, ["summary"]);
  });
}

test("Apply & Sync writes the fields the user selected, locked in Kavita or not", async () => {
  const kavita = await addSeries(LOCKED_SUMMARY);
  const apply = { seriesId: 1, providerId: "anilist", providerSeriesId: "7" };
  const { result } = await kavita.run("apply-series", apply);
  assert.equal(kavita.held().summary, "From the provider");
  assert.equal(kavita.held().summaryLocked, true);
  assert.equal(result.keptProtected, undefined);
  provided.summary = "Updated by the provider";
  await kavita.run("sync-series", { seriesIds: [1] });
  assert.equal(kavita.held().summary, "Updated by the provider");
});

test("Retry sync finishes an Apply & Sync that Kavita refused, locked fields included", async () => {
  const kavita = await addSeries(LOCKED_SUMMARY);
  kavita.state.refuseWrites = true;
  const apply = { seriesId: 1, providerId: "anilist", providerSeriesId: "7" };
  assert.equal((await kavita.run("apply-series", apply)).result.failed, 1);
  kavita.state.refuseWrites = false;
  await kavita.run("sync-series", { seriesIds: [1] });
  assert.equal(kavita.held().summary, "From the provider");
});

test("Auto-match cannot reuse a refused Apply & Sync's selection for a new match", async () => {
  const kavita = await addSeries(LOCKED_SUMMARY);
  kavita.state.refuseWrites = true;
  const apply = { seriesId: 1, providerId: "anilist", providerSeriesId: "8" };
  assert.equal((await kavita.run("apply-series", apply)).result.failed, 1);
  kavita.state.refuseWrites = false;
  const { result } = await kavita.run("match-unmatched");
  assert.equal(kavita.held().summary, "Written by hand");
  assert.deepEqual(result.keptProtected, ["summary"]);
  assert.equal(kavita.held().language, "ja");
});

test("a match from before H-Tosho kept a history of its writes is updated as before", async () => {
  provided.volumeCovers = [{ number: 1, url: "https://provider.test/1.jpg" }];
  const kavita = await addSeries({
    ...LOCKED_SUMMARY,
    volumes: [{ id: 11, minNumber: 1, coverImageLocked: true }],
  });
  upsertMatch({
    kavitaSeriesId: 1,
    status: "matched",
    providerId: "anilist",
    providerSeriesId: "7",
    matchScore: 1,
    metadataJson: null,
    errorMessage: null,
  });
  const asked = refuseCovers();
  await kavita.run("sync-series", { seriesIds: [1] });
  assert.equal(kavita.held().summary, "From the provider");
  assert.deepEqual(asked, ["https://provider.test/1.jpg"]);
});

test("a lock set after the series was unmatched is kept", async () => {
  const kavita = await addSeries({ series: { coverImage: "existing.jpg" } });
  await kavita.run();
  assert.equal(kavita.held().summary, "From the provider");
  await removeSeriesMatch(new KavitaClient(kavita.baseUrl, "key"), 1);
  assert.equal(kavita.held().summaryLocked, false);
  Object.assign(kavita.state.details[1].metadata!, LOCKED_SUMMARY.metadata);
  const { result } = await kavita.run("match-unmatched");
  assert.equal(kavita.held().summary, "Written by hand");
  assert.deepEqual(result.keptProtected, ["summary"]);
});

test("a volume cover locked in Kavita is kept while the others are applied", async () => {
  provided.volumeCovers = [1, 2].map((number) => ({
    number,
    url: `https://provider.test/${number}.jpg`,
  }));
  const kavita = await addSeries({
    volumes: [
      { id: 11, minNumber: 1, coverImageLocked: true },
      { id: 12, minNumber: 2, coverImageLocked: false },
    ],
  });
  const asked = refuseCovers();
  const { result } = await kavita.run();
  assert.deepEqual(asked, ["https://provider.test/2.jpg"]);
  assert.deepEqual(result.keptProtected, ["cover"]);
});

test("a cover locked in Kavita also keeps the volume covers", async () => {
  provided.volumeCovers = [{ number: 1, url: "https://provider.test/1.jpg" }];
  const kavita = await addSeries({
    series: { coverImageLocked: true },
    volumes: [{ id: 11, minNumber: 1 }],
  });
  const asked = refuseCovers();
  const { result } = await kavita.run();
  assert.deepEqual(asked, []);
  assert.deepEqual(result.keptProtected, ["cover"]);
});
