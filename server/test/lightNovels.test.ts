import assert from "node:assert/strict";
import fs from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { KavitaLibraryType } from "../src/kavita/types.js";
import type { MediaType, SearchResult } from "../src/providers/types.js";
import { readJson } from "./helpers/json.js";
import { asWebApp } from "./helpers/webApp.js";
import { fakeKavita, scanJob } from "./helpers/scanKavita.js";

const dataDir = fs.mkdtempSync(path.join(tmpdir(), "htosho-light-novels-"));
process.env.HTOSHO_DATA_DIR = dataDir;

const { initDb, getDb, schema } = await import("../src/db/index.js");
initDb();
const {
  DEFAULT_DOWNLOADER,
  setDownloaderSettings,
  setKavitaConnection,
  setProviderPriorities,
  setProviderSetting,
} = await import("../src/services/settings.js");
const { getProvider } = await import("../src/providers/registry.js");
const { runJob } = await import("../src/jobs/executor.js");
const { kavitaScanTiming } = await import("../src/kavita/libraryOperations.js");
const { listMatchSuggestions } =
  await import("../src/services/matchSuggestions.js");
const api = asWebApp((await import("../src/routes/api.js")).api);
Object.assign(kavitaScanTiming, { pollMs: 1, graceMs: 2 });

const PROVIDERS = ["anilist", "mangadex", "myanimelist"];
const originals = PROVIDERS.map((id) => {
  const provider = getProvider(id)!;
  const { search, getSeriesMetadata } = provider;
  return { provider, search, getSeriesMetadata };
});
const originalFetch = globalThis.fetch;

interface Entry {
  id: string;
  title: string;
  type: MediaType;
}

let catalog: Record<string, Entry[]> = {};
let searchCalls: Array<{
  providerId: string;
  query: string;
  type?: MediaType;
}> = [];

function provide(next: Record<string, Entry[]>) {
  catalog = next;
  for (const id of PROVIDERS)
    setProviderSetting(id, { enabled: Object.hasOwn(next, id) });
  setProviderPriorities(Object.keys(next));
}

beforeEach(() => {
  searchCalls = [];
  for (const { provider } of originals) {
    provider.search = async (query, type) => {
      searchCalls.push({ providerId: provider.id, query, type });
      return (catalog[provider.id] ?? []).map((entry): SearchResult => ({
        providerId: provider.id,
        providerSeriesId: entry.id,
        title: entry.title,
        type: entry.type,
      }));
    };
    provider.getSeriesMetadata = async (id) => {
      const entry = (catalog[provider.id] ?? []).find((e) => e.id === id);
      return {
        providerId: provider.id,
        providerSeriesId: id,
        title: entry?.title ?? id,
        type: entry?.type,
        summary: `Summary for ${entry?.type ?? "unknown"} ${id}`,
        genres: [],
        tags: [],
        writers: [],
        artists: [],
      };
    };
  }
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const { provider, ...original } of originals)
    Object.assign(provider, original);
});

let servers = 0;

async function setupLibraries(
  libraryTypes: Record<number, KavitaLibraryType>,
  seriesByLibrary: Record<number, number[]>,
  names: Record<number, string>,
  folder?: string
) {
  const empty = Object.fromEntries(
    Object.keys(libraryTypes).map((id) => [Number(id), [] as number[]])
  );
  const kavita = fakeKavita(empty, undefined, {
    names,
    folder,
    libraryTypes,
  });
  const baseUrl = `https://novels-${++servers}.test`;
  const connect = () => setKavitaConnection({ baseUrl, apiKey: "key" });
  getDb().delete(schema.seriesMatches).run();
  globalThis.fetch = kavita.fetch;
  connect();
  // Establish baseline on empty libraries, then add series.
  await runJob(scanJob(), () => {});
  kavita.state.libraries = seriesByLibrary;
  connect();
  return {
    kavita,
    async run(...job: Parameters<typeof scanJob>) {
      kavita.written.clear();
      const logs: string[] = [];
      const result = await runJob(scanJob(...job), (_level, msg) =>
        logs.push(msg)
      );
      return { result, written: [...kavita.written], logs };
    },
  };
}

async function matchedRow(libraryId: number, seriesId: number) {
  const rows = await readJson(
    await api.request(`/kavita/libraries/${libraryId}/series`)
  );
  return rows.find((r: { id: number }) => r.id === seriesId);
}

test("same-title manga and light novel match the right entry in each library type", async () => {
  provide({
    anilist: [
      { id: "manga-1", title: "Autumn Letters", type: "MANGA" },
      { id: "novel-1", title: "Autumn Letters", type: "NOVEL" },
    ],
  });
  const env = await setupLibraries(
    { 1: KavitaLibraryType.Manga, 2: KavitaLibraryType.LightNovel },
    { 1: [10], 2: [20] },
    { 10: "Autumn Letters", 20: "Autumn Letters" }
  );

  await env.run("scan-matchable");
  assert.deepEqual(
    listMatchSuggestions()
      .toSorted((a, b) => a.seriesId - b.seriesId)
      .map(({ seriesId, candidate }) => [seriesId, candidate.providerSeriesId]),
    [
      [10, "manga-1"],
      [20, "novel-1"],
    ]
  );
  const { result, written } = await env.run("scan-new");
  assert.equal(result.matched, 2);
  assert.deepEqual(
    written.toSorted((a, b) => a - b),
    [10, 20]
  );

  const mangaMatch = await matchedRow(1, 10);
  const novelMatch = await matchedRow(2, 20);
  assert.equal(mangaMatch.providerSeriesId, "manga-1");
  assert.equal(novelMatch.providerSeriesId, "novel-1");
});

test("library content type guides suggestions and new matches without replacing applied matches", async () => {
  provide({
    anilist: [
      { id: "manga", title: "Autumn Letters", type: "MANGA" },
      { id: "novel", title: "Autumn Letters", type: "NOVEL" },
    ],
  });
  const env = await setupLibraries(
    { 1: KavitaLibraryType.Book, 2: KavitaLibraryType.LightNovel },
    { 1: [10], 2: [20] },
    { 10: "Autumn Letters", 20: "Autumn Letters" }
  );
  const setType = async (library: number, contentType: string) => {
    const response = await api.request(`/libraries/${library}/override`, {
      method: "PUT",
      body: JSON.stringify({ contentType }),
    });
    assert.equal(response.status, 200);
  };
  await env.run("scan-matchable");
  const pending = () =>
    listMatchSuggestions()
      .map((s) => s.seriesId)
      .toSorted((a, b) => a - b);
  assert.deepEqual(pending(), [10, 20]);
  await setType(1, "light-novel");
  assert.deepEqual(pending(), [20]);
  await setType(2, "manga");
  assert.deepEqual(pending(), []);
  await env.run("scan-matchable");
  await setType(1, "automatic");
  assert.deepEqual(pending(), [20]);
  await env.run("clear-overrides", { libraryId: 2 });
  assert.deepEqual(pending(), []);
  await setType(1, "light-novel");
  await setType(2, "manga");
  await env.run("scan-matchable");
  assert.deepEqual(
    Object.fromEntries(
      listMatchSuggestions().map(({ seriesId, candidate }) => [
        seriesId,
        candidate.providerSeriesId,
      ])
    ),
    { 10: "novel", 20: "manga" }
  );
  assert.equal((await env.run("scan-new")).result.matched, 2);
  assert.equal((await matchedRow(1, 10)).providerSeriesId, "novel");
  await setType(2, "automatic");
  const search = await readJson(await api.request("/series/20/identify"));
  assert.equal(search.best.providerSeriesId, "novel");
  assert.equal((await matchedRow(2, 20)).providerSeriesId, "manga");
});

test("choosing a content type keeps following changes to global provider order", async () => {
  provide({ anilist: [], myanimelist: [] });
  await setupLibraries({ 1: KavitaLibraryType.Book }, { 1: [] }, {});
  const saved = await api.request("/libraries/1/override", {
    method: "PUT",
    body: JSON.stringify({ contentType: "light-novel" }),
  });
  assert.equal(saved.status, 200);
  setProviderPriorities(["myanimelist", "anilist", "mangadex"]);
  const settings = await readJson(await api.request("/libraries/1/override"));
  assert.deepEqual(settings.priority, ["myanimelist", "anilist", "mangadex"]);
});

test("a manga library checks later providers for a manga tied with the first provider's novel", async () => {
  provide({
    anilist: [{ id: "novel", title: "Winter Lantern", type: "NOVEL" }],
    mangadex: [{ id: "manga", title: "Winter Lantern", type: "MANGA" }],
  });
  const env = await setupLibraries(
    { 1: KavitaLibraryType.Manga },
    { 1: [10] },
    { 10: "Winter Lantern" }
  );
  await env.run("match-series", { seriesIds: [10] });
  assert.equal((await matchedRow(1, 10)).providerSeriesId, "manga");
});

test("Identify and matching stop if Kavita cannot tell us which library type to search", async () => {
  provide({
    anilist: [{ id: "manga", title: "Winter Lantern", type: "MANGA" }],
  });
  const kavita = fakeKavita({ 2: [20] }, undefined, {
    names: { 20: "Winter Lantern" },
  });
  setKavitaConnection({
    baseUrl: "https://library-offline.test",
    apiKey: "key",
  });
  globalThis.fetch = (input, init) =>
    String(input).endsWith("/Library/libraries")
      ? Promise.resolve(Response.json({}, { status: 403 }))
      : kavita.fetch(input, init);
  const response = await api.request("/series/20/identify", { method: "POST" });
  assert.equal(response.status, 502);
  await assert.rejects(
    runJob(scanJob("match-series", { seriesIds: [20] }), () => {}),
    /libraries|403/i
  );
  assert.deepEqual(searchCalls, []);
  assert.deepEqual(kavita.writes, []);
});

test("light-novel library skips providers without novels, excludes manga candidates, and reports skips in Identify and Tasks", async () => {
  provide({
    mangadex: [{ id: "md-1", title: "Autumn Letters", type: "MANGA" }],
    anilist: [
      { id: "al-manga", title: "Autumn Letters", type: "MANGA" },
      { id: "al-novel", title: "Autumn Letters", type: "NOVEL" },
    ],
  });
  const env = await setupLibraries(
    { 2: KavitaLibraryType.LightNovel },
    { 2: [20] },
    { 20: "Autumn Letters" }
  );

  // Identify dialog search: only novels returned, MangaDex skipped and named in skippedProviders.
  searchCalls = [];
  const identifyRes = await api.request("/series/20/identify", {
    method: "POST",
  });
  assert.equal(identifyRes.status, 200);
  const outcome = await readJson(identifyRes);
  assert.deepEqual(
    outcome.candidates.map((c: { providerSeriesId: string; type: string }) => ({
      id: c.providerSeriesId,
      type: c.type,
    })),
    [{ id: "al-novel", type: "NOVEL" }]
  );
  assert.deepEqual(outcome.searchedProviders, ["anilist"]);
  assert.deepEqual(outcome.skippedProviders, {
    mangadex: "does not list light novels",
  });
  assert.equal(
    searchCalls.some((c) => c.providerId === "mangadex"),
    false
  );
  assert.equal(searchCalls[0]?.type, "NOVEL");

  // Background matching Task logs the skipped provider and applies the novel.
  searchCalls = [];
  const { result, logs } = await env.run("match-unmatched", { libraryId: 2 });
  assert.equal(result.matched, 1);
  assert.equal(
    searchCalls.some((c) => c.providerId === "mangadex"),
    false
  );
  assert.ok(
    logs.some((line) => /MangaDex/i.test(line) && /light novels/i.test(line)),
    `Expected task log to report skipped MangaDex, got: ${logs.join(" | ")}`
  );
  assert.equal((await matchedRow(2, 20)).providerSeriesId, "al-novel");
});

test("light-novel library never suggests or applies a manga-only match, and scan-matchable succeeds when all providers lack novels", async () => {
  provide({
    mangadex: [{ id: "md-1", title: "Only A Manga", type: "MANGA" }],
    anilist: [{ id: "al-manga", title: "Only A Manga", type: "MANGA" }],
  });
  const env = await setupLibraries(
    { 2: KavitaLibraryType.LightNovel },
    { 2: [21] },
    { 21: "Only A Manga" }
  );

  const scanRes = await env.run("scan-matchable");
  assert.equal(scanRes.result.matchable, 0);
  assert.deepEqual(listMatchSuggestions(), []);

  const matchRes = await env.run("match-unmatched", { libraryId: 2 });
  assert.equal(matchRes.result.matched, 0);
  assert.equal(matchRes.result.suggested, undefined);
  assert.deepEqual(listMatchSuggestions(), []);

  // Only MangaDex enabled: scan-matchable completes cleanly and logs the skip.
  provide({
    mangadex: [{ id: "md-1", title: "Only A Manga", type: "MANGA" }],
  });
  searchCalls = [];
  const mdOnly = await env.run("scan-matchable");
  assert.equal(mdOnly.result.matchable, 0);
  assert.equal(searchCalls.length, 0);
  assert.ok(
    mdOnly.logs.some(
      (line) => /MangaDex/i.test(line) && /light novels/i.test(line)
    ),
    `Expected scan-matchable log to report skipped MangaDex, got: ${mdOnly.logs.join(" | ")}`
  );
});

test("in a manga library, manga wins over an equal-scoring novel in Identify and suggestions, while two manga still tie", async () => {
  provide({
    anilist: [
      { id: "al-novel", title: "Night Post", type: "NOVEL" },
      { id: "al-manga", title: "Night Post", type: "MANGA" },
    ],
  });
  const env = await setupLibraries(
    { 1: KavitaLibraryType.Manga },
    { 1: [11] },
    { 11: "Night Post" }
  );

  const identifyRes = await api.request("/series/11/identify");
  assert.equal(identifyRes.status, 200);
  const outcome = await readJson(identifyRes);
  assert.equal(outcome.certain, true);
  assert.equal(outcome.best.providerSeriesId, "al-manga");
  assert.equal(outcome.best.type, "MANGA");
  assert.deepEqual(
    outcome.candidates.map((c: { providerSeriesId: string; type: string }) => [
      c.providerSeriesId,
      c.type,
    ]),
    [
      ["al-manga", "MANGA"],
      ["al-novel", "NOVEL"],
    ]
  );

  // Two equal manga still tie and become a suggestion.
  provide({
    anilist: [
      { id: "al-manga-1", title: "Night Post", type: "MANGA" },
      { id: "al-manga-2", title: "Night Post", type: "MANGA" },
    ],
  });
  const tie = await env.run("match-unmatched", { libraryId: 1 });
  assert.equal(tie.result.matched, 0);
  assert.equal(tie.result.suggested, 1);
});

test("a pasted provider URL is accepted regardless of library type and carries the entry's real type", async () => {
  provide({
    mangadex: [
      {
        id: "ab8ab6ec-0b19-444f-8ed3-02ad65d7a834",
        title: "Autumn Letters",
        type: "MANGA",
      },
    ],
    anilist: [{ id: "85135", title: "Winter Lantern", type: "NOVEL" }],
  });
  await setupLibraries(
    { 1: KavitaLibraryType.Manga, 2: KavitaLibraryType.LightNovel },
    { 1: [10], 2: [20] },
    { 10: "Winter Lantern", 20: "Autumn Letters" }
  );

  // MangaDex manga URL pasted into a light-novel library is still accepted.
  const mdRes = await api.request("/series/20/manual-match", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: "https://mangadex.org/title/ab8ab6ec-0b19-444f-8ed3-02ad65d7a834/autumn-letters",
    }),
  });
  assert.equal(mdRes.status, 200);
  const mdBody = await readJson(mdRes);
  assert.equal(mdBody.candidate.providerId, "mangadex");
  assert.equal(mdBody.candidate.type, "MANGA");

  // AniList novel URL (/manga/...) pasted into a manga library is accepted and carries type NOVEL.
  const alRes = await api.request("/series/10/manual-match", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      url: "https://anilist.co/manga/85135/Winter-Lantern",
    }),
  });
  assert.equal(alRes.status, 200);
  const alBody = await readJson(alRes);
  assert.equal(alBody.candidate.providerId, "anilist");
  assert.equal(alBody.candidate.type, "NOVEL");
  assert.equal(alBody.preview.type, "NOVEL");
});

test("titles of light-novel series without CBZ files stay unchanged when matched", async () => {
  const folder = path.join(dataDir, "novels-epub");
  const epub = path.join(folder, "30", "Volume 1.epub");
  fs.mkdirSync(path.dirname(epub), { recursive: true });
  fs.writeFileSync(epub, Buffer.from("fake epub content"));
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: folder });

  provide({
    anilist: [{ id: "novel-30", title: "Autumn Letters", type: "NOVEL" }],
  });
  const env = await setupLibraries(
    { 2: KavitaLibraryType.LightNovel },
    { 2: [30] },
    { 30: "Autumn Letters Vol. 1" },
    folder
  );

  const { result } = await env.run("match-unmatched", { libraryId: 2 });
  assert.equal(result.matched, 1);
  // Metadata was written, but /Series/update (rename) was NOT called.
  assert.equal(
    env.kavita.writes.some((w) => w.url.endsWith("/Series/metadata")),
    true
  );
  assert.equal(
    env.kavita.writes.some((w) => w.url.endsWith("/Series/update")),
    false
  );
});
