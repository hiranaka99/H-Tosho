import { writeCbz } from "./helpers/archives.js";
import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it, test } from "node:test";
import type { SearchResult } from "../src/providers/types.js";
import { mangaDexProvider } from "../src/providers/mangadex.js";
import { webAppHeaders } from "./helpers/webApp.js";
import { readJson } from "./helpers/json.js";
import { fakeKavita, scanJob } from "./helpers/scanKavita.js";

const { initDb, getDb, schema } = await import("../src/db/index.js");
initDb();
const {
  DEFAULT_DOWNLOADER,
  setDownloaderSettings,
  setKavitaConnection,
  setProviderPriorities,
  setProviderSetting,
} = await import("../src/services/settings.js");
const { upsertMatch } = await import("../src/services/matchRecords.js");
const { getProvider } = await import("../src/providers/registry.js");
const { runJob } = await import("../src/jobs/executor.js");
const { kavitaScanTiming } = await import("../src/kavita/libraryOperations.js");
const { listMatchSuggestions, rejectMatchCandidate } =
  await import("../src/services/matchSuggestions.js");
const { autoMatch } = await import("../src/match/autoMatcher.js");
const { api } = await import("../src/routes/api.js");
const { readComicInfo } = await import("../src/lib/cbz.js");
const { parseComicInfo } = await import("../src/downloader/comicinfo.js");
Object.assign(kavitaScanTiming, { pollMs: 1, graceMs: 2 });

const PROVIDERS = ["anilist", "mangadex", "myanimelist"];
const originals = PROVIDERS.map((id) => {
  const provider = getProvider(id)!;
  const { search, getSeriesMetadata } = provider;
  return { provider, search, getSeriesMetadata };
});
const originalFetch = globalThis.fetch;

/** What each Metadata Provider answers to any search: entry id to its title. */
type Catalog = Record<string, Record<string, string>>;
let catalog: Catalog = {};
/** The entries on other Metadata Providers that an entry, "provider:id", links to. */
let links: Record<string, Record<string, string>> = {};
/** What kind of entry a provider says "provider:id" is. */
let kinds: Record<string, Pick<SearchResult, "oneShot" | "colored">> = {};

/** Enable exactly the Metadata Providers in the catalog, searched in its order. */
function provide(
  next: Catalog,
  linked: typeof links = {},
  kind: typeof kinds = {}
) {
  catalog = next;
  links = linked;
  kinds = kind;
  for (const id of PROVIDERS)
    setProviderSetting(id, { enabled: Object.hasOwn(next, id) });
  setProviderPriorities(Object.keys(next));
}

beforeEach(() => {
  for (const { provider } of originals) {
    provider.search = async () =>
      Object.entries(catalog[provider.id] ?? {}).map(
        ([providerSeriesId, title]): SearchResult => ({
          providerId: provider.id,
          providerSeriesId,
          title,
          type: "MANGA",
          sameWork: links[`${provider.id}:${providerSeriesId}`],
          ...kinds[`${provider.id}:${providerSeriesId}`],
        })
      );
    provider.getSeriesMetadata = async (id) => ({
      providerId: provider.id,
      providerSeriesId: id,
      title: catalog[provider.id][id],
      summary: "From the provider",
      url:
        provider.id === "anilist"
          ? `https://anilist.co/manga/${id}`
          : undefined,
      genres: [],
      tags: [],
      writers: [],
      artists: [],
    });
  }
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  for (const { provider, ...original } of originals)
    Object.assign(provider, original);
});

let servers = 0;
/** A Kavita whose library was empty when a scan first saw it, then got series 1. */
async function addSeries(
  name: string,
  folder?: string,
  pages?: number,
  ids: { aniListId?: number; malId?: number } = {}
) {
  const kavita = fakeKavita({ 1: [] }, undefined, {
    names: { 1: name },
    folder,
    details: {
      1: {
        series: { pages, ...ids },
        ...(folder ? { files: [path.join(folder, "1", "Chapter 1.cbz")] } : {}),
      },
    },
  });
  const baseUrl = `https://certain-${++servers}.test`;
  const connect = () => setKavitaConnection({ baseUrl, apiKey: "key" });
  getDb().delete(schema.seriesMatches).run();
  globalThis.fetch = kavita.fetch;
  connect();
  await runJob(scanJob(), () => {});
  kavita.state.libraries = { 1: [1] };
  connect();
  return {
    state: kavita.state,
    /** Run a Task: its result, and the series it wrote to Kavita. */
    async run(...job: Parameters<typeof scanJob>) {
      kavita.written.clear();
      const result = await runJob(scanJob(...job), () => {});
      return { result, written: [...kavita.written] };
    },
  };
}

const suggestions = () =>
  listMatchSuggestions().map(({ name, libraryName, candidate }) => ({
    name,
    libraryName,
    title: candidate.title,
  }));

/** The candidate Home offers first: its id, and whether Kavita has that id. */
function firstSuggested() {
  const [{ candidate }] = listMatchSuggestions();
  return [candidate.providerSeriesId, candidate.idInKavita];
}

/** The series' match as the Libraries page lists it. */
async function match() {
  const [row] = await readJson(await api.request("/kavita/libraries/1/series"));
  const { status, providerSeriesId, matchScore, confirmed } = row;
  return { status, providerSeriesId, matchScore, confirmed };
}

/** A match an earlier version applied at 75%, which nobody confirmed. */
const recordMatch = (status: "matched" | "failed") =>
  upsertMatch({
    kavitaSeriesId: 1,
    status,
    providerId: "anilist",
    providerSeriesId: "7",
    matchScore: 0.75,
    metadataJson: null,
    errorMessage: null,
  });

/** The user applies a candidate with the score Identify showed for it. */
const applyCandidate = (providerSeriesId: string, score: number) =>
  [
    "apply-series",
    { seriesId: 1, providerId: "anilist", providerSeriesId, score },
  ] as const;

const TASKS = [
  ["the scheduled scan", "scan-new", {}],
  ["Refresh library", "scan-new", { libraryId: 1 }],
  ["Auto-match unmatched", "match-unmatched", { libraryId: 1 }],
] as const;

for (const [name, type, payload] of TASKS) {
  test(`${name} applies a certain match`, async () => {
    provide({ anilist: { 7: "Berserk", 8: "Berserk of Gluttony" } });
    const kavita = await addSeries("Berserk Vol. 3");
    const { result, written } = await kavita.run(type, payload);
    assert.deepEqual(written, [1]);
    assert.equal(result.matched, 1);
    assert.deepEqual(suggestions(), []);
  });

  for (const [why, series, titles, suggested] of [
    [
      "a longer title",
      "Frieren",
      ["Frieren: Beyond Journey's End"],
      "Frieren: Beyond Journey's End",
    ],
    [
      "another part",
      "JoJo's Bizarre Adventure Part 4",
      ["JoJo's Bizarre Adventure Part 7"],
    ],
    ["a part only one title names", "JoJo Part 4", ["JoJo"], "JoJo"],
    ["two equally good candidates", "Monster", ["Monster", "Monster"]],
  ] as const)
    test(`${name} suggests ${why} and writes nothing`, async () => {
      provide({ anilist: Object.fromEntries(titles.entries()) });
      const kavita = await addSeries(series);
      const { result, written } = await kavita.run(type, payload);
      assert.deepEqual(written, []);
      assert.equal(result.matched, 0);
      assert.equal(result.failed, 0);
      assert.equal(result.suggested, 1);
      assert.deepEqual(suggestions(), [
        {
          name: series,
          libraryName: "Library 1",
          title: suggested ?? titles[0],
        },
      ]);
    });
}

test("an uncertain match leaves the titles inside CBZ files alone", async () => {
  const folder = path.join(dataDir, "library");
  const file = path.join(folder, "1", "Chapter 1.cbz");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const name = "Berserk (Digital)";
  writeCbz(file, {
    comicInfo: `<ComicInfo><Series>${name}</Series></ComicInfo>`,
  });
  const seriesInFile = async () =>
    parseComicInfo((await readComicInfo(file))!).fields.Series;
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: folder });
  const kavita = await addSeries(name, folder);

  provide({ anilist: { 7: "Berserk", 8: "Berserk" } });
  await kavita.run("match-unmatched");
  assert.equal(await seriesInFile(), name);
  provide({ anilist: { 7: "Berserk" } });
  await kavita.run("match-unmatched");
  assert.equal(await seriesInFile(), "Berserk");
});

test("an uncertain match from the first Metadata Provider leaves room for a certain one from the next", async () => {
  provide({ anilist: { 7: "JoJo" }, mangadex: { 8: "JoJo Part 4" } });
  const kavita = await addSeries("JoJo Part 4");
  assert.deepEqual((await kavita.run()).written, [1]);
  assert.equal((await match()).providerSeriesId, "8");
});

test("equally good entries with the same numeric ID on different providers are only suggested", async () => {
  provide({ anilist: { 7: "Monster" }, mangadex: { 7: "Monster" } });
  const kavita = await addSeries("Monster");
  const { result, written } = await kavita.run();
  assert.deepEqual(written, []);
  assert.equal(result.suggested, 1);
  assert.deepEqual(suggestions(), [
    { name: "Monster", libraryName: "Library 1", title: "Monster" },
  ]);
});

for (const order of [
  ["anilist", "mangadex"],
  ["mangadex", "anilist"],
])
  test(`one manga listed by two linked providers is matched to the first one, ${order[0]}`, async () => {
    const titles = {
      anilist: { 7: "Monster" },
      mangadex: { "md-7": "Monster" },
    };
    provide(
      Object.fromEntries(
        order.map((id) => [id, titles[id as keyof typeof titles]])
      ),
      { "mangadex:md-7": { anilist: "7" } }
    );
    const kavita = await addSeries("Monster");
    const { result, written } = await kavita.run();
    assert.deepEqual(written, [1]);
    assert.equal(result.matched, 1);
    assert.equal(
      (await match()).providerSeriesId,
      order[0] === "anilist" ? "7" : "md-7"
    );
    assert.deepEqual(suggestions(), []);
  });

test("AniList and MyAnimeList entries of one manga are recognised by their link", async () => {
  provide(
    { anilist: { 7: "Monster" }, myanimelist: { 1: "Monster" } },
    { "anilist:7": { myanimelist: "1" } }
  );
  const kavita = await addSeries("Monster");
  assert.deepEqual((await kavita.run()).written, [1]);
  assert.equal((await match()).providerSeriesId, "7");
});

for (const [why, catalogs, linked] of [
  [
    "links to another manga",
    { anilist: { 7: "Monster" }, mangadex: { "md-8": "Monster" } },
    { "mangadex:md-8": { anilist: "8" } },
  ],
  [
    "links to it on one provider and away from it on another",
    { anilist: { 7: "Monster" }, mangadex: { "md-7": "Monster" } },
    {
      "anilist:7": { myanimelist: "1" },
      "mangadex:md-7": { anilist: "7", myanimelist: "2" },
    },
  ],
  [
    "is a second edition without a link",
    {
      anilist: { 7: "Monster" },
      mangadex: { "md-7": "Monster", colored: "Monster" },
    },
    { "mangadex:md-7": { anilist: "7" } },
  ],
  [
    "is a second edition on the first provider",
    {
      mangadex: { "md-7": "Monster", colored: "Monster" },
      anilist: { 7: "Monster" },
    },
    { "mangadex:md-7": { anilist: "7" }, "mangadex:colored": { anilist: "7" } },
  ],
] as const)
  test(`an equally good entry that ${why} still leaves the choice to the user`, async () => {
    provide(catalogs, linked);
    const kavita = await addSeries("Monster");
    const { result, written } = await kavita.run();
    assert.deepEqual(written, []);
    assert.equal(result.suggested, 1);
  });

for (const [providerId, providerSeriesId] of [
  ["anilist", "7"],
  ["mangadex", "md-7"],
] as const)
  test(`a manga whose ${providerId} entry the user rejected is not applied once it is certain`, async () => {
    const titles = {
      anilist: { 7: "Monster" },
      mangadex: { "md-7": "Monster" },
    };
    provide(titles);
    const kavita = await addSeries("Monster");
    await kavita.run();
    assert.ok(rejectMatchCandidate(1, providerId, providerSeriesId));
    provide(titles, { "mangadex:md-7": { anilist: "7" } });
    for (const [, type, payload] of TASKS)
      assert.deepEqual((await kavita.run(type, payload)).written, []);
  });

for (const [pages, matched] of [
  [4000, true],
  [151, true],
  [150, false],
  [45, false],
  [undefined, false],
] as const)
  for (const [name, type, payload] of TASKS)
    test(`${name} ${matched ? "passes over" : "asks about"} a pilot with the same title for a series of ${pages ?? "unknown"} pages`, async () => {
      provide(
        {
          anilist: { 1: "Naruto", 2: "Naruto" },
          mangadex: { serial: "Naruto", pilot: "Naruto" },
        },
        {
          "mangadex:serial": { anilist: "2" },
          "mangadex:pilot": { anilist: "1" },
        },
        { "anilist:1": { oneShot: true }, "mangadex:pilot": { oneShot: true } }
      );
      const kavita = await addSeries("Naruto", undefined, pages);
      const { written } = await kavita.run(type, payload);
      assert.deepEqual(written, matched ? [1] : []);
      if (matched) assert.equal((await match()).providerSeriesId, "2");
      else assert.equal(suggestions().length, 1);
    });

test("Identify lists the series before a pilot with the same title", async () => {
  provide(
    { anilist: { 1: "Naruto", 2: "Naruto" } },
    {},
    { "anilist:1": { oneShot: true } }
  );
  await addSeries("Naruto", undefined, 4000);
  const { candidates } = await readJson(
    await api.request("/series/1/identify", { headers: webAppHeaders })
  );
  assert.deepEqual(
    candidates.map((c: { providerSeriesId: string }) => c.providerSeriesId),
    ["2", "1"]
  );
});

test("a one-shot that is the only entry with the title is still applied", async () => {
  provide({ anilist: { 1: "Naruto" } }, {}, { "anilist:1": { oneShot: true } });
  const kavita = await addSeries("Naruto", undefined, 4000);
  assert.deepEqual((await kavita.run()).written, [1]);
});

for (const [name, written, chosen] of [
  ["Kaiju No. 8", [1], "7"],
  // The name fits both titles equally once its brackets are ignored.
  ["Kaiju No. 8 (Digital Colour)", [], undefined],
  ["Kaiju No. 8 (Fan Colored)", [1], "fan"],
] as const)
  test(`"${name}" is ${chosen ? `matched to ${chosen}` : "left to the user"} when a coloured edition fits too`, async () => {
    provide(
      {
        anilist: { 7: "Kaiju No. 8" },
        mangadex: {
          "md-7": "Kaiju No. 8",
          fan: chosen === "fan" ? "Kaiju No. 8 (Fan Colored)" : "Kaiju No. 8",
        },
      },
      { "mangadex:md-7": { anilist: "7" } },
      { "mangadex:fan": { colored: true } }
    );
    const kavita = await addSeries(name);
    assert.deepEqual((await kavita.run()).written, written);
    if (chosen) assert.equal((await match()).providerSeriesId, chosen);
  });

for (const [name, type, payload] of TASKS)
  test(`${name} settles a tie with the AniList id Kavita has`, async () => {
    provide({ anilist: { 7: "Monster", 8: "Monster" } });
    const kavita = await addSeries("Monster", undefined, undefined, {
      aniListId: 8,
      malId: 0,
    });
    assert.deepEqual((await kavita.run(type, payload)).written, [1]);
    assert.equal((await match()).providerSeriesId, "8");
    assert.deepEqual(suggestions(), []);
  });

for (const [why, name, ids, catalogs, linked, chosen] of [
  [
    "a MyAnimeList id settles a tie through AniList's link",
    "Monster",
    { malId: 1 },
    { anilist: { 7: "Monster", 8: "Monster" } },
    { "anilist:7": { myanimelist: "2" }, "anilist:8": { myanimelist: "1" } },
    "8",
  ],
  [
    "an AniList id settles a tie through MangaDex's link",
    "Monster",
    { aniListId: 8 },
    { mangadex: { "md-7": "Monster", "md-8": "Monster" } },
    { "mangadex:md-7": { anilist: "7" }, "mangadex:md-8": { anilist: "8" } },
    "md-8",
  ],
  [
    "the first provider in the user's order wins when several have the id's entry",
    "Monster",
    { aniListId: 8 },
    { mangadex: { "md-8": "Monster" }, anilist: { 8: "Monster" } },
    { "mangadex:md-8": { anilist: "8" } },
    "md-8",
  ],
  [
    "an id is enough for a title that only partly matches",
    "Frieren",
    { aniListId: 7 },
    { anilist: { 7: "Frieren: Beyond Journey's End" } },
    {},
    "7",
  ],
  [
    "an id of 0 is no id",
    "Monster",
    { aniListId: 0, malId: 0 },
    { anilist: { 7: "Monster", 8: "Monster" } },
    {},
    undefined,
  ],
  [
    "an id whose entry has a worse title than another is not trusted",
    "Frieren",
    { aniListId: 7 },
    { anilist: { 7: "Frieren: Beyond Journey's End", 8: "Frieren" } },
    {},
    undefined,
  ],
  [
    "an id whose entry is another part is not trusted",
    "JoJo Part 4",
    { aniListId: 7 },
    { anilist: { 7: "JoJo Part 7" } },
    {},
    undefined,
  ],
  [
    "an id whose entry has an unrelated title is not trusted",
    "Monster",
    { aniListId: 7 },
    { anilist: { 7: "Yotsuba" } },
    {},
    undefined,
  ],
  [
    "AniList and MyAnimeList ids of different manga leave the choice to the user",
    "Monster",
    { aniListId: 7, malId: 2 },
    { anilist: { 7: "Monster" } },
    { "anilist:7": { myanimelist: "1" } },
    undefined,
  ],
  [
    "ids the providers can't be compared with change nothing",
    "Monster",
    { malId: 1 },
    { anilist: { 7: "Monster" } },
    {},
    "7",
  ],
] as const)
  test(why, async () => {
    provide(catalogs, linked);
    const kavita = await addSeries(name, undefined, undefined, ids);
    assert.deepEqual((await kavita.run()).written, chosen ? [1] : []);
    if (chosen) assert.equal((await match()).providerSeriesId, chosen);
    else assert.equal(suggestions().length, 1);
  });

test("the entry of an id is read when the search doesn't return it", async () => {
  provide({ anilist: { 7: "Monster" } });
  getProvider("anilist")!.search = async () => [];
  const kavita = await addSeries("Monster", undefined, undefined, {
    aniListId: 7,
  });
  assert.deepEqual((await kavita.run()).written, [1]);
  assert.equal((await match()).providerSeriesId, "7");
});

test("an id whose entry the search missed stops another exact title from being applied", async () => {
  provide({ anilist: { 7: "Yotsuba", 8: "Monster" } });
  const { search } = getProvider("anilist")!;
  getProvider("anilist")!.search = async (...args) =>
    (await search(...args)).filter((r) => r.providerSeriesId !== "7");
  const kavita = await addSeries("Monster", undefined, undefined, {
    aniListId: 7,
  });
  assert.deepEqual((await kavita.run()).written, []);
  // Both can be reviewed: the exact title first, then the entry of the id.
  assert.deepEqual(firstSuggested(), ["8", undefined]);
  rejectMatchCandidate(1, "anilist", "8");
  assert.deepEqual(firstSuggested(), ["7", true]);
});

test("an id whose entry can't be read leaves the exact title to the user", async () => {
  provide({ anilist: { 8: "Monster" } });
  getProvider("anilist")!.getSeriesMetadata = async () => {
    throw new Error("not found");
  };
  const kavita = await addSeries("Monster", undefined, undefined, {
    aniListId: 7,
  });
  assert.deepEqual((await kavita.run()).written, []);
  assert.equal(suggestions().length, 1);
});

test("a manga's id does not bring it into a light-novel library", async () => {
  provide({ anilist: { 7: "Monster" } });
  const { candidates, certain } = await autoMatch(
    { id: 1, name: "Monster" },
    {
      type: "NOVEL",
      knownEntries: { anilist: "7" },
      credentials: {},
      providerOrder: ["anilist"],
    }
  );
  assert.deepEqual(candidates, []);
  assert.equal(certain, false);
});

test("an id is ignored once H-Tosho wrote the link it may come from", async () => {
  provide({ anilist: { 7: "Monster" } });
  const kavita = await addSeries("Monster");
  assert.deepEqual((await kavita.run()).written, [1]);
  // Kavita+ looks up both ids from that link, then the series is unmatched.
  Object.assign(kavita.state.details[1].series!, { aniListId: 7, malId: 1 });
  getDb().delete(schema.seriesMatches).run();
  provide(
    { anilist: { 7: "Monster", 8: "Monster" } },
    { "anilist:7": { myanimelist: "1" } }
  );
  assert.deepEqual((await kavita.run("match-unmatched")).written, []);
  assert.equal(suggestions().length, 1);
});

test("a rejected candidate is not applied because Kavita has its id", async () => {
  provide({ anilist: { 7: "Monster", 8: "Monster" } });
  const kavita = await addSeries("Monster");
  await kavita.run();
  rejectMatchCandidate(1, "anilist", "7");
  Object.assign(kavita.state.details[1].series!, { aniListId: 7 });
  assert.deepEqual((await kavita.run("match-unmatched")).written, []);
});

test("Identify marks the entry Kavita has the id of and lists it first", async () => {
  provide({ anilist: { 7: "Monster", 8: "Monster" } });
  await addSeries("Monster", undefined, undefined, { aniListId: 8 });
  const { candidates } = await readJson(
    await api.request("/series/1/identify", { headers: webAppHeaders })
  );
  assert.deepEqual(
    candidates.map((c: { providerSeriesId: string; idInKavita?: boolean }) => [
      c.providerSeriesId,
      c.idInKavita,
    ]),
    [
      ["8", true],
      ["7", undefined],
    ]
  );
});

test("a candidate the user rejected is not suggested again", async () => {
  provide({ anilist: { 7: "Frieren: Beyond Journey's End" } });
  const kavita = await addSeries("Frieren");
  await kavita.run();
  rejectMatchCandidate(1, "anilist", "7");
  const { result, written } = await kavita.run("match-unmatched");
  assert.deepEqual(written, []);
  assert.equal(result.suggested, undefined);
  assert.deepEqual(suggestions(), []);
});

for (const [name, type, payload] of [
  ...TASKS,
  ["Matching the series again", "match-series", { seriesId: 1 }],
] as const)
  test(`${name} leaves a match in Needs review as it is`, async () => {
    provide({ anilist: { 7: "Frieren: Beyond Journey's End" } });
    const kavita = await addSeries("Frieren");
    recordMatch("matched");
    const before = await match();
    assert.deepEqual((await kavita.run(type, payload)).written, []);
    assert.deepEqual(await match(), before);
    assert.equal(
      (await readJson(await api.request("/series/low-confidence"))).count,
      1
    );
    assert.deepEqual(suggestions(), []);
  });

test("Retry sync applies the match the user chose, however uncertain", async () => {
  provide({ anilist: { 7: "Frieren: Beyond Journey's End", 8: "Frieren" } });
  const kavita = await addSeries("Frieren");
  await kavita.run(...applyCandidate("7", 0.75));
  const before = await match();
  assert.equal(before.providerSeriesId, "7");
  const { result, written } = await kavita.run("sync-series", {
    seriesIds: [1],
  });
  assert.deepEqual(written, [1]);
  assert.equal(result.matched, 1);
  assert.deepEqual(await match(), before);
});

test("a match whose apply failed stays recorded when the search is uncertain", async () => {
  provide({ anilist: { 7: "Frieren: Beyond Journey's End" } });
  const kavita = await addSeries("Frieren");
  recordMatch("failed");
  const before = await match();
  assert.deepEqual((await kavita.run("match-unmatched")).written, []);
  assert.deepEqual(await match(), before);
  assert.equal(suggestions().length, 1);
});

test("Identify returns the current score but leaves a prior match in Needs review", async () => {
  provide({ anilist: { 7: "Monster" } });
  await addSeries("Monster");
  recordMatch("matched");
  const before = await match();
  for (const method of ["GET", "POST"]) {
    const result = await readJson(
      await api.request("/series/1/identify", {
        method,
        headers: webAppHeaders,
      })
    );
    assert.equal(result.candidates[0].score, 1);
    assert.deepEqual(await match(), before);
    assert.equal(
      (await readJson(await api.request("/series/low-confidence"))).count,
      1
    );
  }
});

/** MangaDex's cover lookup with no covers, so autoMatch never retries it with backoff. */
function emptyMangaDexCovers(url: string): Response | undefined {
  if (url.startsWith("https://api.mangadex.org/cover?"))
    return Response.json({ result: "ok", response: "collection", data: [] });
  return undefined;
}

const matchOnMangaDex = (name: string) =>
  autoMatch(
    { id: 1, name },
    {
      providerOrder: ["mangadex"],
      credentials: {},
    }
  );

const mangaDexEntry = (id: string, en: string, alt?: string) => ({
  id,
  attributes: {
    title: { en },
    altTitles: alt ? [{ "ja-ro": alt }] : [],
    originalLanguage: "ja",
  },
  relationships: [],
});

const mangaDexFinds = (data: unknown[]) => {
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    const covers = emptyMangaDexCovers(url);
    if (covers) return covers;
    if (url.startsWith("https://api.mangadex.org/manga?"))
      return Response.json({ result: "ok", response: "collection", data });
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
};

describe("autoMatch candidate matching and tie-breaking", () => {
  beforeEach(() => {
    for (const { provider, ...original } of originals)
      Object.assign(provider, original);
    mangaDexProvider.clearCache();
  });

  it("collapses the same title returned by repeated provider searches", async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const covers = emptyMangaDexCovers(url);
      if (covers) return covers;
      if (url.startsWith("https://api.mangadex.org/manga?")) {
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            {
              id: "dup-1",
              attributes: {
                title: { en: "Gamma" },
                year: 2025,
                description: { en: "live desc" },
              },
              relationships: [],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const outcome = await autoMatch(
      { id: 1, name: "Alpha - Beta" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
      }
    );

    assert.equal(
      outcome.candidates.filter((c) => c.providerSeriesId === "dup-1").length,
      1
    );
  });

  it("breaks exact score ties by token overlap with the series name", async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const covers = emptyMangaDexCovers(url);
      if (covers) return covers;
      if (url.startsWith("https://api.mangadex.org/manga?")) {
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            // Lower overlap listed first: must not win the 0.92 tie by position.
            {
              id: "low-1",
              attributes: {
                title: { en: "Romance 101" },
                year: 2018,
                description: { en: "d" },
              },
              relationships: [],
            },
            {
              id: "high-1",
              attributes: {
                title: {
                  en: "The Quintessential Quintuplets - A Fifth of Romance (Doujinshi)",
                },
                year: 2024,
                description: { en: "d" },
              },
              relationships: [],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${url}`);
    }) as typeof fetch;

    const outcome = await autoMatch(
      { id: 1, name: "A Fifth of Romance" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
      }
    );

    assert.equal(outcome.best?.providerSeriesId, "high-1");
  });

  it("retries separator-delimited parts when the full name matches nothing, scoring title variants", async () => {
    globalThis.fetch = (async (input: unknown) => {
      const url = String(input);
      const covers = emptyMangaDexCovers(url);
      if (covers) return covers;
      if (!url.startsWith("https://api.mangadex.org/manga?"))
        throw new Error(`Unexpected fetch: ${url}`);
      if (url.includes("title=Aizome&")) {
        return Response.json({
          result: "ok",
          response: "collection",
          data: [
            {
              id: "aizome-1",
              attributes: {
                title: { "ja-ro": "Aizome" },
                altTitles: [{ en: "Filled with LOVE" }],
                year: 2020,
                description: { en: "d" },
              },
              relationships: [],
            },
          ],
        });
      }
      return Response.json({
        result: "ok",
        response: "collection",
        data: [
          {
            id: "noise-1",
            attributes: {
              title: {
                en: "A Picky Eater Wants to Fill Her Stomach with Love",
              },
              year: 2016,
              description: { en: "d" },
            },
            relationships: [],
          },
        ],
      });
    }) as typeof fetch;

    const outcome = await autoMatch(
      { id: 1, name: "Aizome - Fill With LOVE" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
      }
    );

    assert.equal(outcome.matched, true);
    assert.equal(outcome.best?.providerSeriesId, "aizome-1");
    assert.equal(outcome.best?.title, "Aizome");
  });

  it("finds Houkai Kazoku through a pipe-separated alias when the full search returns another work", async () => {
    const queries: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const covers = emptyMangaDexCovers(String(input));
      if (covers) return covers;
      const url = new URL(String(input));
      assert.equal(url.origin + url.pathname, "https://api.mangadex.org/manga");
      const query = url.searchParams.get("title")!;
      queries.push(query);
      const data =
        query === "Houkai Kazoku"
          ? [
              {
                id: "8b05c633-d42c-443f-a75b-e0e44c5b09f6",
                attributes: {
                  title: { en: "Kazoku Soukanzu" },
                  altTitles: [
                    { "ja-ro": "Houkai Kazoku" },
                    { "ja-ro": "Ketsuen" },
                    { en: "Hankouki" },
                  ],
                },
                relationships: [],
              },
            ]
          : [
              {
                id: "3e6911b1-7294-4cfe-bff0-81e9ca0be8b6",
                attributes: { title: { en: "Daraku Kazokuron" } },
                relationships: [],
              },
            ];
      return Response.json({ data });
    }) as typeof fetch;
    const outcome = await autoMatch(
      { id: 1, name: "Houkai Kazoku | Dysfunctional Family" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
      }
    );
    assert.equal(outcome.matched, true);
    assert.equal(
      outcome.best?.providerSeriesId,
      "8b05c633-d42c-443f-a75b-e0e44c5b09f6"
    );
    assert.equal(outcome.best?.title, "Houkai Kazoku");
    assert.ok(queries.includes("Houkai Kazoku"));
    assert.equal(
      queries.includes("Dysfunctional Family"),
      false,
      "background matching exits fallback parts once threshold is met"
    );
  });

  it("exits compound fallback parts early at >= 0.97 in searchAll mode and still checks later parts below that bar", async () => {
    const highQueries: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const covers = emptyMangaDexCovers(String(input));
      if (covers) return covers;
      const query = new URL(String(input)).searchParams.get("title") ?? "";
      highQueries.push(query);
      if (query === "Exact First Part") {
        return Response.json({
          data: [
            {
              id: "exact-1",
              attributes: {
                title: { en: "Exact First Part - Unused Subtitle" },
              },
              relationships: [],
            },
          ],
        });
      }
      return Response.json({ data: [] });
    }) as typeof fetch;

    const high = await autoMatch(
      { id: 1, name: "Exact First Part - Unused Subtitle" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
        searchAll: true,
      }
    );
    assert.equal(high.matched, true);
    assert.equal(high.best?.score, 1);
    assert.ok(highQueries.includes("Exact First Part"));
    assert.equal(highQueries.includes("Unused Subtitle"), false);

    // When part 1 only hits below 0.97, searchAll continues to part 2.
    const lowQueries: string[] = [];
    globalThis.fetch = (async (input: unknown) => {
      const covers = emptyMangaDexCovers(String(input));
      if (covers) return covers;
      const query = new URL(String(input)).searchParams.get("title") ?? "";
      lowQueries.push(query);
      if (query === "First Segment") {
        return Response.json({
          data: [
            {
              id: "partial-1",
              attributes: { title: { en: "First Segment" } },
              relationships: [],
            },
          ],
        });
      }
      if (query === "Second Segment") {
        return Response.json({
          data: [
            {
              id: "exact-2",
              attributes: {
                title: { en: "First Segment - Second Segment" },
              },
              relationships: [],
            },
          ],
        });
      }
      return Response.json({ data: [] });
    }) as typeof fetch;

    const low = await autoMatch(
      { id: 2, name: "First Segment - Second Segment" },
      {
        providerOrder: ["mangadex"],
        credentials: {},
        searchAll: true,
      }
    );
    assert.equal(low.best?.providerSeriesId, "exact-2");
    assert.ok(lowQueries.includes("First Segment"));
    assert.ok(lowQueries.includes("Second Segment"));
  });

  it("matches a series named in its own script to the candidate carrying that title", async () => {
    mangaDexFinds([
      {
        id: "clock",
        attributes: {
          title: { en: "Sky Clock" },
          altTitles: [{ ja: "青空時計" }],
          originalLanguage: "ja",
        },
        relationships: [],
      },
      {
        id: "post",
        attributes: {
          title: { en: "Amber Post Office" },
          altTitles: [{ ja: "琥珀の郵便局" }],
          originalLanguage: "ja",
        },
        relationships: [],
      },
    ]);
    const outcome = await matchOnMangaDex("琥珀の郵便局");
    assert.equal(outcome.matched, true);
    assert.equal(outcome.best?.providerSeriesId, "post");
    assert.equal(outcome.best?.score, 1);
    assert.equal(outcome.best?.title, "琥珀の郵便局");
    const other = outcome.candidates.find(
      (candidate) => candidate.providerSeriesId === "clock"
    );
    assert.ok(other && other.score < 0.2, String(other?.score));
  });

  it("does not match through the few Latin letters such a name also has", async () => {
    mangaDexFinds([
      {
        id: "quartz",
        attributes: { title: { en: "Re:Quartz" }, originalLanguage: "ja" },
        relationships: [],
      },
    ]);
    const outcome = await matchOnMangaDex("北風旅団 re");
    assert.equal(outcome.matched, false);
  });

  it("picks the named part whatever order the provider lists them in", async () => {
    const jojo = "JoJo's Bizarre Adventure";
    const found = [
      mangaDexEntry("part-7", `${jojo} Part 7`),
      mangaDexEntry("series", jojo),
      mangaDexEntry("part-4", `${jojo} Part 4`),
    ];
    for (const list of [found, found.toReversed()]) {
      mangaDexProvider.clearCache();
      mangaDexFinds(list);
      const part = await matchOnMangaDex(`${jojo} Part 4`);
      assert.equal(part.best?.providerSeriesId, "part-4");

      const series = await matchOnMangaDex(jojo);
      assert.equal(series.best?.providerSeriesId, "series");
    }
  });

  it("compares ties by the alternate title closest to the series name", async () => {
    const jojo = "JoJo's Bizarre Adventure";
    const found = [
      mangaDexEntry("series", jojo),
      mangaDexEntry("part-4", jojo, `${jojo} Part 4`),
    ];
    for (const list of [found, found.toReversed()]) {
      mangaDexProvider.clearCache();
      mangaDexFinds(list);
      const { best } = await matchOnMangaDex(`${jojo} Part 4`);
      assert.equal(best?.providerSeriesId, "part-4");
      assert.equal(best?.title, `${jojo} Part 4`);
    }
  });

  it("is not certain when another candidate fits as well as the best one", async () => {
    mangaDexFinds([
      mangaDexEntry("one", "Monster"),
      mangaDexEntry("two", "Monster"),
      mangaDexEntry("musume", "Monster Musume"),
    ]);
    const outcome = await matchOnMangaDex("Monster");
    assert.equal(outcome.best?.providerSeriesId, "one");
    assert.equal(outcome.best?.score, 1);
    assert.equal(outcome.certain, false);
  });
});
