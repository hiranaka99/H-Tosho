import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { readJson } from "./helpers/json.js";
import {
  fakeKavita,
  scanJob,
  type FakeLibraries,
} from "./helpers/scanKavita.js";

process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-library-baseline-")
);
// The DB module reads HTOSHO_DATA_DIR at module initialization, so these test imports must follow the environment setup.
const { initDb } = await import("../src/db/index.js");
initDb();
const { setKavitaConnection, setProviderSetting } =
  await import("../src/services/settings.js");
const { getProvider } = await import("../src/providers/registry.js");
const { runJob } = await import("../src/jobs/executor.js");
const { kavitaScanTiming } = await import("../src/kavita/libraryOperations.js");
const { listMatchSuggestions } =
  await import("../src/services/matchSuggestions.js");
const { api } = await import("../src/routes/api.js");
Object.assign(kavitaScanTiming, { pollMs: 1, graceMs: 2 });

const provider = getProvider("anilist")!;
const { search, getSeriesMetadata } = provider;
const originalFetch = globalThis.fetch;

let servers = 0;
/** Connect H-Tosho to a Kavita server it has never seen. */
function connect(libraries: FakeLibraries) {
  const kavita = fakeKavita(libraries);
  const baseUrl = `https://kavita-${++servers}.test`;
  globalThis.fetch = kavita.fetch;
  setKavitaConnection({ baseUrl, apiKey: "key" });
  return {
    ...kavita,
    baseUrl,
    /** Kavita's libraries change; reconnecting drops the cached library list. */
    setLibraries(next: FakeLibraries) {
      kavita.state.libraries = next;
      setKavitaConnection({ baseUrl, apiKey: "key" });
    },
    /** Run a Task and return the series it wrote to Kavita. */
    async run(...job: Parameters<typeof scanJob>) {
      kavita.written.clear();
      await runJob(scanJob(...job), () => {});
      return [...kavita.written].toSorted((a, b) => a - b);
    },
  };
}

beforeEach(() => {
  for (const id of ["anilist", "mangadex", "myanimelist"])
    setProviderSetting(id, { enabled: id === "anilist" });
  // Every series has one candidate with exactly its title.
  provider.search = async (title) => [
    {
      providerId: "anilist",
      providerSeriesId: title,
      title,
      type: "MANGA",
    },
  ];
  provider.getSeriesMetadata = async (id) => ({
    providerId: "anilist",
    providerSeriesId: id,
    title: id,
    description: "From the provider",
    genres: [],
    tags: [],
    writers: [],
    artists: [],
  });
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  Object.assign(provider, { search, getSeriesMetadata });
});

for (const [name, payload] of [
  ["the scheduled scan", {}],
  ["Refresh library", { libraryId: 1 }],
] as const)
  test(`${name} leaves the series of a library it has not seen alone, then matches the ones added later`, async () => {
    const kavita = connect({ 1: [11, 12] });
    assert.deepEqual(await kavita.run("scan-new", payload), []);
    kavita.setLibraries({ 1: [11, 12, 13] });
    assert.deepEqual(await kavita.run("scan-new", payload), [13]);
    assert.deepEqual(await kavita.run("scan-new", payload), []);
  });

test("a library added to Kavita later starts with its own baseline", async () => {
  const kavita = connect({ 1: [11] });
  await kavita.run();
  kavita.setLibraries({ 1: [11, 12], 2: [21, 22] });
  assert.deepEqual(await kavita.run(), [12]);
  kavita.setLibraries({ 1: [11, 12], 2: [21, 22, 23] });
  assert.deepEqual(await kavita.run(), [23]);
});

test("the first series added to a library that was empty is matched", async () => {
  const kavita = connect({ 1: [] });
  await kavita.run();
  kavita.setLibraries({ 1: [11] });
  assert.deepEqual(await kavita.run(), [11]);
});

test("another Kavita server with the same library numbers starts with its own baseline", async () => {
  await connect({ 1: [11] }).run();
  assert.deepEqual(await connect({ 1: [11, 12] }).run(), []);
});

test("a baseline waits for a scan that Kavita finished", async () => {
  const kavita = connect({ 1: [11] });
  kavita.state.scanStatusFails = true;
  assert.deepEqual(await kavita.run(), []);
  // The rest of the library arrives while H-Tosho could not follow the scan.
  kavita.setLibraries({ 1: [11, 12] });
  kavita.state.scanStatusFails = false;
  assert.deepEqual(await kavita.run(), []);
  kavita.setLibraries({ 1: [11, 12, 13] });
  assert.deepEqual(await kavita.run(), [13]);
});

test("baseline series are offered as match suggestions without a write to Kavita", async () => {
  const kavita = connect({ 1: [11, 12] });
  await kavita.run();
  assert.deepEqual(await kavita.run("scan-matchable"), []);
  assert.deepEqual(
    listMatchSuggestions()
      .toSorted((a, b) => a.seriesId - b.seriesId)
      .map((item) => [item.seriesId, item.candidate.title]),
    [
      [11, "Series 11"],
      [12, "Series 12"],
    ]
  );
});

test("Auto-match unmatched includes baseline series", async () => {
  const kavita = connect({ 1: [11, 12] });
  await kavita.run();
  assert.deepEqual(
    await kavita.run("match-unmatched", { libraryId: 1 }),
    [11, 12]
  );
});

const saveAutoMatch = (autoMatch: boolean) =>
  api.request("/libraries/1/override", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ autoMatch }),
  });
const autoMatchIsOn = async () =>
  (await readJson(await api.request("/libraries/1/override"))).autoMatch;

test("turning Auto-match new series on affects only series added from then on", async () => {
  const kavita = connect({ 1: [11] });
  await kavita.run();
  assert.equal((await saveAutoMatch(false)).status, 200);
  kavita.setLibraries({ 1: [11, 12] });
  assert.deepEqual(await kavita.run(), []);
  assert.equal((await saveAutoMatch(true)).status, 200);
  kavita.setLibraries({ 1: [11, 12, 13] });
  assert.deepEqual(await kavita.run(), [13]);
});

test("saving Auto-match new series while it is on keeps the baseline", async () => {
  const kavita = connect({ 1: [11] });
  await kavita.run();
  kavita.setLibraries({ 1: [11, 12] });
  await saveAutoMatch(true);
  assert.deepEqual(await kavita.run(), [12]);
});

test("Auto-match new series stays off when Kavita cannot list the library", async () => {
  const kavita = connect({ 1: [11] });
  await saveAutoMatch(false);
  kavita.state.offline = true;
  const reply = await saveAutoMatch(true);
  assert.equal(reply.status, 502);
  assert.match((await readJson(reply)).error, /Kavita/);
  assert.equal(await autoMatchIsOn(), false);
});

test("clearing a library's overrides turns matching on for series added from then on", async () => {
  const kavita = connect({ 1: [11] });
  await kavita.run();
  await saveAutoMatch(false);
  kavita.setLibraries({ 1: [11, 12] });
  await kavita.run("clear-overrides", { libraryId: 1 });
  assert.equal(await autoMatchIsOn(), true);
  kavita.setLibraries({ 1: [11, 12, 13] });
  assert.deepEqual(await kavita.run(), [13]);
});
