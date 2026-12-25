import type { JobPayload } from "../src/contracts/jobs.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, mock, test } from "node:test";
import type { Job } from "../src/jobs/queue.js";
import type { MatchUpdate } from "../src/contracts/matchUpdates.js";
import type { SeriesTitleChoices } from "../src/contracts/providerResults.js";
import { readJson } from "./helpers/json.js";
import { asWebApp } from "./helpers/webApp.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-title-lang-"));
process.env.HTOSHO_DATA_DIR = dataDir;

// The DB module reads HTOSHO_DATA_DIR at module initialization, so these test imports must follow the environment setup.
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { parseComicInfo } = await import("../src/downloader/comicinfo.js");
const { readComicInfo } = await import("../src/lib/cbz.js");
const { setKavitaConnection, setProviderSetting, setTitleLanguage } =
  await import("../src/services/settings.js");
const { runJob } = await import("../src/jobs/executor.js");
const api = asWebApp((await import("../src/routes/api.js")).api);
const { anilistPacing } = await import("../src/providers/anilistClient.js");
Object.assign(anilistPacing, { minIntervalMs: 0, retryBaseMs: 1 });

initDb();
const newInstallLanguage: unknown = (
  await readJson(await api.request("/settings"))
).titleLanguage;
const originalFetch = globalThis.fetch;

const ROMAJI = "Sousou no Frieren";
const ENGLISH = "Frieren: Beyond Journey's End";
const NATIVE = "葬送のフリーレン";
type Titles = { romaji?: string; english?: string; native?: string };

/** The AniList entry the stubs serve; a test changes it to change the provider. */
let titles: Titles;
let tests = 0;
let kavita: { name: string; tags: string[]; dir: string };
let seriesUpdateCalls = 0;

beforeEach(() => {
  titles = { romaji: ROMAJI, english: ENGLISH, native: NATIVE };
  kavita = { name: ENGLISH, tags: [], dir: "" };
  seriesUpdateCalls = 0;
  for (const table of [
    schema.matchUpdates,
    schema.seriesMatches,
    schema.seriesPlainTitleChoices,
    schema.libraryOverrides,
  ])
    getDb().delete(table).run();
  // A known installation ID: without one, every Task asks Kavita for it and waits
  // through the retries, because this mock does not answer that request.
  setKavitaConnection({
    baseUrl: "https://kavita.example",
    apiKey: "secret",
    installId: "test-install",
  });
  for (const id of ["anilist", "mangadex", "myanimelist"])
    setProviderSetting(id, { enabled: id === "anilist" });
  setTitleLanguage("english");
  // AniList replies are cached for ten minutes; each test starts an hour later.
  mock.timers.enable({ apis: ["Date"], now: Date.now() + 3_600_000 * ++tests });
  globalThis.fetch = fakeServices;
});
afterEach(() => {
  mock.timers.reset();
  globalThis.fetch = originalFetch;
});

/** AniList with one entry, and a Kavita that holds one series (id 42) in library 7. */
const fakeServices = (async (input, init) => {
  const url = String(input);
  if (url.startsWith("https://graphql.anilist.co")) {
    const media = {
      id: 118586,
      title: { romaji: null, english: null, native: null, ...titles },
      synonyms: ["Frieren at the Funeral"],
      format: "MANGA",
      genres: ["Fantasy"],
      status: "RELEASING",
    };
    return Response.json({
      data: String(init?.body).includes("Page(")
        ? { Page: { media: [media] } }
        : { Media: media },
    });
  }
  if (url.endsWith("/api/Series/update")) {
    seriesUpdateCalls++;
    kavita.name = (JSON.parse(String(init?.body)) as { name: string }).name;
    return Response.json({ ok: true });
  }
  const series = {
    id: 42,
    libraryId: 7,
    name: kavita.name,
    sortName: kavita.name,
    folderPath: kavita.dir,
  };
  if (url.endsWith("/api/Series/42")) return Response.json(series);
  if (url.includes("/api/Series/all-v2")) return Response.json([series]);
  if (url.includes("/api/Library/libraries"))
    return Response.json([
      { id: 7, name: "Test", type: 0, folders: [dataDir] },
    ]);
  if (url.includes("/api/Search/chapters-by-series?"))
    return Response.json(
      fs
        .readdirSync(kavita.dir)
        .map((file) => ({ files: [{ filePath: path.join(kavita.dir, file) }] }))
    );
  if (url.includes("/api/Series/metadata?"))
    return Response.json({
      id: 1,
      seriesId: 42,
      tags: kavita.tags.map((title, id) => ({ id: id + 1, title })),
    });
  if (init?.method === "POST") return Response.json({ ok: true });
  throw new Error(`Unexpected fetch: ${url}`);
}) as typeof fetch;

/** Put the series on disk under `name`, with two chapters whose ComicInfo says so. */
function library(name: string, tags: string[] = []): string[] {
  const dir = fs.mkdtempSync(path.join(dataDir, "series-"));
  kavita = { name, tags, dir };
  return [1, 2].map((chapter) => {
    const file = path.join(dir, `${chapter}.cbz`);
    fs.writeFileSync(
      file,
      buildZip([
        { name: "page.jpg", data: Buffer.from(`image-${chapter}`) },
        {
          name: "ComicInfo.xml",
          data: Buffer.from(
            `<ComicInfo><Title>Chapter ${chapter}</Title><Series>${name}</Series></ComicInfo>`
          ),
        },
      ])
    );
    return file;
  });
}

const fileTitles = (files: string[]) =>
  Promise.all(
    files.map(
      async (file) => parseComicInfo((await readComicInfo(file))!).fields.Series
    )
  );

const run = (type: Job["type"], payload: JobPayload = {}) =>
  runJob(
    {
      id: 900,
      type,
      payload,
      status: "running",
      progressCurrent: 0,
      progressTotal: 1,
      result: null,
      errorMessage: null,
      createdAt: new Date().toISOString(),
      startedAt: null,
      finishedAt: null,
      dismissedAt: null,
    },
    () => {}
  );
const ONE_SERIES = { seriesId: 42, seriesIds: [42] };

test("an English series matched on AniList keeps its title in Kavita and in its CBZ files", async () => {
  const files = library(ENGLISH);
  const before = files.map((file) => fs.readFileSync(file));
  const result = await run("match-series", ONE_SERIES);
  assert.equal(result.matched, 1);
  assert.equal(kavita.name, ENGLISH);
  assert.deepEqual(await fileTitles(files), [ENGLISH, ENGLISH]);
  assert.deepEqual(
    files.map((file) => fs.readFileSync(file)),
    before,
    "no archive was rewritten"
  );
});

const preview = async () =>
  (await readJson(
    await api.request("/series/42/candidates/anilist/118586")
  )) as { titleChoices: SeriesTitleChoices };

for (const [language, written] of [
  ["english", ENGLISH],
  ["romaji", ROMAJI],
  ["native", NATIVE],
  ["provider", ROMAJI],
] as const)
  test(`title language ${language}: Identify, automatic matching and syncs use "${written}"`, async () => {
    setTitleLanguage(language);
    for (const type of ["match-series", "sync-series"] as const) {
      const files = library("Frieren at the Funeral");
      const { titleChoices } = await preview();
      assert.equal(titleChoices.defaultTitle, written);
      assert.deepEqual(
        titleChoices.options.toSorted(),
        [ROMAJI, ENGLISH, NATIVE, "Frieren at the Funeral"].toSorted(),
        "every title can still be chosen"
      );
      await run(type, ONE_SERIES);
      assert.equal(kavita.name, written);
      assert.deepEqual(await fileTitles(files), [written, written]);
    }
  });

for (const [language, available, expected] of [
  ["romaji", { english: ENGLISH, native: NATIVE }, ENGLISH],
  ["native", { english: " ", romaji: ROMAJI }, ROMAJI],
  ["english", { romaji: ROMAJI, native: NATIVE }, ROMAJI],
  ["english", { native: NATIVE }, NATIVE],
  ["english", {}, "Unknown"],
] as const)
  test(`title language ${language} falls back to "${expected}" when AniList has ${Object.keys(available).join(" and ") || "no title"}`, async () => {
    library("Frieren at the Funeral");
    setTitleLanguage(language);
    titles = available;
    assert.equal((await preview()).titleChoices.defaultTitle, expected);
  });

for (const [language, title] of [
  ["english", ENGLISH],
  ["romaji", ROMAJI],
  ["native", NATIVE],
] as const)
  test(`title language ${language} keeps the Edition Label and a plain-title choice`, async () => {
    setTitleLanguage(language);
    const labelled = `${title} (Uncensored)`;
    library("Frieren at the Funeral (Uncensored)");
    await run("sync-series", ONE_SERIES);
    assert.equal(kavita.name, labelled);

    await run("apply-series", {
      seriesId: 42,
      providerId: "anilist",
      providerSeriesId: "118586",
      selectedTitle: title,
      cover: false,
    });
    assert.equal(kavita.name, title);
    // The plain choice also holds once the release's tags ask for the label.
    kavita.tags = ["uncensored"];
    const { titleChoices } = await preview();
    assert.equal(titleChoices.defaultTitle, title);
    assert.ok(titleChoices.options.includes(labelled));
    const files = library(labelled, ["uncensored"]);
    await run("sync-series", ONE_SERIES);
    assert.deepEqual(await fileTitles(files), [title, title]);
  });

test("Settings start with English on a new install and save only known title languages", async () => {
  assert.equal(newInstallLanguage, "english");
  const save = (titleLanguage: unknown) =>
    api.request("/settings/title-language", {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ titleLanguage }),
    });
  assert.equal((await save("native")).status, 200);
  for (const unknown of ["french", "", null, undefined])
    assert.equal((await save(unknown)).status, 400);
  const settings = await readJson(await api.request("/settings"));
  assert.equal(settings.titleLanguage, "native");
});

/** Re-read the matched entry, as the scheduled check does, and list the title changes it proposes. */
async function proposedTitles(): Promise<string[]> {
  await run("refresh-matched");
  const { items } = (await readJson(await api.request("/home/updates"))) as {
    items: MatchUpdate[];
  };
  return items.flatMap(({ changes }) =>
    changes
      .filter(({ field }) => field === "title")
      .map(({ summary }) => summary)
  );
}
const apply = (selectedTitle?: string, excludedFields?: string[]) =>
  run("apply-series", {
    seriesId: 42,
    providerId: "anilist",
    providerSeriesId: "118586",
    ...(selectedTitle ? { selectedTitle } : {}),
    ...(excludedFields ? { excludedFields } : {}),
    cover: false,
  });

test("an update check proposes a former synonym when it becomes the English title", async () => {
  titles = { romaji: ROMAJI };
  library(ROMAJI);
  await run("match-series", ONE_SERIES);
  assert.equal(kavita.name, ROMAJI);
  titles = { romaji: ROMAJI, english: "Frieren at the Funeral" };
  assert.deepEqual(await proposedTitles(), ["Title: Frieren at the Funeral"]);
});

test("an update check proposes the title in the chosen language once the provider adds it", async () => {
  titles = { romaji: ROMAJI };
  library("Frieren at the Funeral");
  await run("match-series", ONE_SERIES);
  assert.equal(kavita.name, ROMAJI);
  assert.deepEqual(await proposedTitles(), []);
  titles = { romaji: ROMAJI, english: ENGLISH };
  assert.deepEqual(await proposedTitles(), [`Title: ${ENGLISH}`]);
  // Past the ten minutes an AniList reply is cached.
  mock.timers.tick(700_000);
  await apply();
  assert.deepEqual(await proposedTitles(), []);
});

for (const [name, selectedTitle] of [
  ["left to the setting", undefined],
  ["confirmed in the dialog", `${ROMAJI} (Uncensored)`],
  ["confirmed as the plain title", ROMAJI],
] as const)
  test(`after the title language changes, update checks propose the new title when the old one was ${name}`, async () => {
    setTitleLanguage("romaji");
    library("Frieren at the Funeral (Uncensored)");
    await apply(selectedTitle);
    assert.deepEqual(await proposedTitles(), []);
    // AniList's default is the romaji title: nothing would change.
    setTitleLanguage("provider");
    assert.deepEqual(await proposedTitles(), []);
    setTitleLanguage("english");
    assert.deepEqual(await proposedTitles(), [`Title: ${ENGLISH}`]);
    // Setting it back withdraws the proposal without another check.
    setTitleLanguage("romaji");
    const { items } = await readJson(await api.request("/home/updates"));
    assert.deepEqual(items, []);
  });

test("a title the user picked instead of the chosen language is not proposed for change", async () => {
  library("Frieren at the Funeral");
  await apply(ROMAJI);
  assert.equal(kavita.name, ROMAJI);
  assert.deepEqual(await proposedTitles(), []);
  setTitleLanguage("native");
  assert.deepEqual(await proposedTitles(), []);
});

test("a series that already has the title in the chosen language gets no title proposal", async () => {
  setTitleLanguage("provider");
  library(ENGLISH);
  await apply(undefined, ["title"]);
  assert.equal(kavita.name, ENGLISH);
  setTitleLanguage("english");
  assert.deepEqual(await proposedTitles(), []);
});

test("a dismissed update comes back when the title language asks for another title", async () => {
  setTitleLanguage("provider");
  library(ROMAJI);
  await run("sync-series", ONE_SERIES);
  titles = { ...titles, romaji: "Sōsō no Frieren" };
  assert.deepEqual(await proposedTitles(), ["Title: Sōsō no Frieren"]);
  await api.request("/home/updates/42/dismiss", { method: "POST" });
  assert.deepEqual(await proposedTitles(), []);
  setTitleLanguage("english");
  assert.deepEqual(await proposedTitles(), [`Title: ${ENGLISH}`]);
});

const saveLibraryLanguage = (libraryId: number, titleLanguage: unknown) =>
  api.request(`/libraries/${libraryId}/override`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ titleLanguage }),
  });

const put = async (url: string, value: unknown) => {
  const response = await api.request(url, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(value),
  });
  assert.equal(response.status, 200);
};
const readOverride = async (id: number) =>
  readJson(await api.request(`/libraries/${id}/override`));

test("saving a title language leaves the library's provider order inherited or explicit", async () => {
  await put("/settings/priorities", { priorities: ["anilist", "mangadex"] });
  await put("/libraries/8/override", {
    priority: ["anilist"],
    autoMatch: false,
  });
  for (const id of [7, 8]) {
    assert.equal((await saveLibraryLanguage(id, "keep")).status, 200);
    assert.equal((await readOverride(id)).titleLanguage, "keep");
  }
  await put("/settings/priorities", { priorities: ["mangadex", "anilist"] });
  assert.deepEqual(
    (await readOverride(7)).priority,
    (await readOverride(9)).priority
  );
  assert.deepEqual((await readOverride(8)).priority, ["anilist"]);
  assert.equal((await readOverride(8)).autoMatch, false);
  await put("/libraries/7/override", { autoMatch: false });
  assert.equal((await readOverride(7)).titleLanguage, "keep");
  await put("/settings/priorities", { priorities: [] });
  assert.deepEqual(
    (await readOverride(7)).priority,
    (await readOverride(9)).priority
  );
});

test("a library can override the global title language and fall back to it with null", async () => {
  setTitleLanguage("english");
  const files = library("Frieren at the Funeral");
  assert.equal(
    (await readJson(await api.request("/libraries/7/override"))).titleLanguage,
    null
  );
  for (const bad of ["french", "", 42])
    assert.equal((await saveLibraryLanguage(7, bad)).status, 400);

  assert.equal((await saveLibraryLanguage(7, "native")).status, 200);
  assert.equal(
    (await readJson(await api.request("/libraries/7/override"))).titleLanguage,
    "native"
  );
  assert.equal((await preview()).titleChoices.defaultTitle, NATIVE);
  await run("match-series", ONE_SERIES);
  assert.equal(kavita.name, NATIVE);
  assert.deepEqual(await fileTitles(files), [NATIVE, NATIVE]);

  // Clearing the library override falls back to the global language, and setting it back withdraws the proposal without another check.
  assert.deepEqual(await proposedTitles(), []);
  assert.equal((await saveLibraryLanguage(7, null)).status, 200);
  assert.deepEqual(await proposedTitles(), [`Title: ${ENGLISH}`]);
  const before = await api.request("/home/updates");
  const etag = before.headers.get("etag");
  assert.equal((await saveLibraryLanguage(7, "native")).status, 200);
  const after = await api.request("/home/updates", {
    headers: etag ? { "If-None-Match": etag } : {},
  });
  assert.equal(after.status, 200);
  assert.deepEqual((await readJson(after)).items, []);
});

for (const [scope, enableKeep] of [
  [
    "globally",
    async () =>
      api.request("/settings/title-language", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ titleLanguage: "keep" }),
      }),
  ],
  ["per library", () => saveLibraryLanguage(7, "keep")],
] as const)
  test(`Keep current title (${scope}) skips title writes on automatic applies and skips title updates`, async () => {
    assert.equal((await enableKeep()).status, 200);
    for (const type of ["match-series", "sync-series"] as const) {
      const files = library("Frieren at the Funeral");
      const before = files.map((file) => fs.readFileSync(file));
      seriesUpdateCalls = 0;
      const result = await run(type, ONE_SERIES);
      assert.equal(result.matched, 1);
      assert.equal(seriesUpdateCalls, 0, "no title write sent to Kavita");
      assert.equal(kavita.name, "Frieren at the Funeral");
      assert.deepEqual(
        files.map((file) => fs.readFileSync(file)),
        before,
        "no CBZ archive rewritten"
      );
    }

    // Even when the provider adds a brand new title, update checks propose no title change.
    titles = {
      romaji: "Brand New Romaji",
      english: "Brand New English",
      native: "Brand New Native",
    };
    assert.deepEqual(await proposedTitles(), []);

    // Identify preview asks to leave title unchecked while keeping every title selectable.
    mock.timers.tick(700_000);
    const { titleChoices } = await preview();
    assert.equal(titleChoices.keepCurrentTitle, true);
    assert.ok(titleChoices.options.includes("Brand New English"));
    assert.ok(titleChoices.options.includes("Brand New Romaji"));

    // User can still explicitly check title in Identify and apply any chosen title.
    const files = library("Frieren at the Funeral");
    await apply("Brand New Romaji");
    assert.equal(kavita.name, "Brand New Romaji");
    assert.deepEqual(await fileTitles(files), [
      "Brand New Romaji",
      "Brand New Romaji",
    ]);
    // Because the user picked that title explicitly, switching to English leaves it alone.
    setTitleLanguage("english");
    await saveLibraryLanguage(7, null);
    assert.deepEqual(await proposedTitles(), []);
  });

test("switching from Keep current title to a language proposes that language for auto-matched series", async () => {
  assert.equal((await saveLibraryLanguage(7, "keep")).status, 200);
  library("Frieren at the Funeral");
  await run("match-series", ONE_SERIES);
  assert.equal(kavita.name, "Frieren at the Funeral");
  assert.deepEqual(await proposedTitles(), []);
  assert.equal((await saveLibraryLanguage(7, "english")).status, 200);
  assert.deepEqual(await proposedTitles(), [`Title: ${ENGLISH}`]);
});

test("switching to Keep current title withdraws a waiting title update without another check", async () => {
  setTitleLanguage("romaji");
  library(ROMAJI);
  await run("match-series", ONE_SERIES);
  setTitleLanguage("english");
  assert.deepEqual(await proposedTitles(), [`Title: ${ENGLISH}`]);
  assert.equal((await saveLibraryLanguage(7, "keep")).status, 200);
  const { items } = await readJson(await api.request("/home/updates"));
  assert.deepEqual(items, []);
});
