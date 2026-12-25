import type { JobPayload } from "../src/contracts/jobs.js";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import type { Job } from "../src/jobs/queue.js";
import { readJson } from "./helpers/json.js";
import { webAppHeaders } from "./helpers/webApp.js";

process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-confirm-")
);
const { initDb, getDb, schema } = await import("../src/db/index.js");
initDb();
const { setKavitaConnection, setProviderSetting } =
  await import("../src/services/settings.js");
const { getProvider } = await import("../src/providers/registry.js");
const { runJob } = await import("../src/jobs/executor.js");
const { api } = await import("../src/routes/api.js");
const provider = getProvider("anilist")!;
const originalSearch = provider.search;
const originalMetadata = provider.getSeriesMetadata;
const originalFetch = globalThis.fetch;
let candidateId = "accepted";
let failPush = false;

beforeEach(() => {
  getDb().delete(schema.seriesMatches).run();
  // A known installation ID: without one, every Task asks Kavita for it and waits
  // through the retries, because this mock does not answer that request.
  setKavitaConnection({
    baseUrl: "https://kavita.test",
    apiKey: "test-key",
    installId: "test-install",
  });
  for (const id of ["anilist", "mangadex", "myanimelist"])
    setProviderSetting(id, { enabled: id === "anilist" });
  candidateId = "accepted";
  failPush = false;
  provider.search = async () => [
    {
      providerId: "anilist",
      providerSeriesId: candidateId,
      title: "Example",
      type: "MANGA",
    },
  ];
  provider.getSeriesMetadata = async (id) => ({
    providerId: "anilist",
    providerSeriesId: id,
    title: "Example",
    genres: [],
    tags: [],
    writers: [],
    artists: [],
  });
  globalThis.fetch = (async (input: unknown) => {
    const url = String(input);
    if (url.endsWith("/Series/1"))
      return Response.json({
        id: 1,
        libraryId: 1,
        name: "Example",
        coverImage: "series-1.png",
      });
    if (url.includes("/Series/metadata?"))
      return Response.json({ seriesId: 1 });
    if (url.endsWith("/Series/update"))
      return failPush ? Response.json({}, { status: 403 }) : Response.json({});
    if (
      url.endsWith("/Series/scan") ||
      url.endsWith("/Series/refresh-metadata")
    )
      return Response.json({});
    if (url.endsWith("/Library/libraries"))
      return Response.json([{ id: 1, name: "Manga", type: 0 }]);
    if (url.includes("/Series/all-v2"))
      return Response.json([{ id: 1, libraryId: 1, name: "Example" }]);
    throw new Error(`Unexpected fetch: ${url}`);
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = originalFetch;
  provider.search = originalSearch;
  provider.getSeriesMetadata = originalMetadata;
});

function job(type: Job["type"], payload: JobPayload): Job {
  return {
    id: 999,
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
  };
}
for (const type of ["match-series", "sync-series"] as const) {
  test(`${type} resolves the entire batch with at most six simultaneous series lookups on failure`, async () => {
    const fetch = globalThis.fetch;
    const seriesIds = Array.from({ length: 15 }, (_, i) => i + 1);
    const seen: number[] = [];
    let active = 0;
    let peak = 0;
    globalThis.fetch = async (input, init) => {
      const match = /\/Series\/(\d+)$/.exec(String(input));
      if (!match) return fetch(input, init);
      const id = Number(match[1]);
      seen.push(id);
      peak = Math.max(peak, ++active);
      await new Promise((resolve) => setImmediate(resolve));
      active--;
      return id === 2
        ? Response.json({}, { status: 403 })
        : Response.json({ id, libraryId: 1, name: "Example" });
    };
    await assert.rejects(
      runJob(job(type, { seriesIds }), () => {}),
      /403/
    );
    assert.deepEqual(seen, seriesIds);
    assert.equal(peak, 6);
  });
}

const row = () => getDb().select().from(schema.seriesMatches).get()!;
const apply = () =>
  runJob(
    job("apply-series", {
      seriesId: 1,
      providerId: "anilist",
      providerSeriesId: candidateId,
      score: 0.39,
      cover: false,
    }),
    () => {}
  );

test("confirmation survives Identify and syncing the same identity, but not a different match", async () => {
  await apply();
  assert.equal(row().confirmed, true);
  assert.equal(row().matchScore, 0.39);
  const library = await readJson(
    await api.request("/kavita/libraries/1/series")
  );
  assert.equal(
    library[0].confirmed,
    true,
    "library cards receive the stored confirmation"
  );
  assert.equal(
    library[0].providerSeriesId,
    candidateId,
    "library cards receive providerSeriesId so Identify can preview the match immediately"
  );
  assert.equal((await api.request("/series/1/identify")).status, 200);
  assert.equal(row().matchScore, 0.39, "another app's page changes no score");
  assert.equal(
    (await api.request("/series/1/identify", { headers: webAppHeaders }))
      .status,
    200
  );
  assert.equal(row().matchScore, 0.39, "even a web app GET is read-only");
  assert.equal(
    (
      await api.request("/series/1/identify", {
        method: "POST",
        headers: webAppHeaders,
      })
    ).status,
    200
  );
  assert.equal(row().confirmed, true);
  assert.equal(row().matchScore, 0.39, "Identify preserves the applied score");
  await runJob(job("sync-series", { seriesIds: [1] }), () => {});
  assert.equal(row().confirmed, true);
  candidateId = "different";
  await runJob(job("match-series", { seriesId: 1 }), () => {});
  assert.equal(row().providerSeriesId, "different");
  assert.equal(
    row().confirmed,
    false,
    "another candidate needs its own approval"
  );
});

test("failed applies do not approve a new candidate, and retries record confirmation", async () => {
  failPush = true;
  assert.equal((await apply()).failed, 1);
  assert.equal(row().status, "failed");
  assert.equal(row().confirmed, false);
  failPush = false;
  await apply();
  assert.equal(row().confirmed, true);
  assert.equal(
    (await readJson(await api.request("/series/low-confidence"))).count,
    0
  );
  failPush = true;
  await apply();
  assert.equal(
    row().confirmed,
    true,
    "a sync error does not revoke an existing approval"
  );
  candidateId = "different";
  await apply();
  assert.equal(
    row().confirmed,
    false,
    "approval cannot carry over to a failed replacement"
  );
});

test("unmatching removes confirmation and the next automatic match is unconfirmed", async () => {
  await apply();
  assert.equal(
    (await api.request("/series/1/match", { method: "DELETE" })).status,
    200
  );
  assert.equal(getDb().select().from(schema.seriesMatches).all().length, 0);
  await runJob(job("match-series", { seriesId: 1 }), () => {});
  assert.equal(row().confirmed, false);
});
