/**
 * The Better editions routes for a search over libraries: reading and saving
 * the ticked libraries, starting a search for them, and the refusal of a
 * second search. No Task runs here: a started search stays queued.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, beforeEach, test } from "node:test";
import { readJson } from "./helpers/json.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-better-edition-library-routes-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema } = await import("../src/db/index.js");
const { setKavitaConnection } = await import("../src/services/settings.js");
const { api } = await import("../src/routes/api.js");
initDb();

const originalFetch = globalThis.fetch;

const ticked = async () => {
  const response = await api.request("/doujin/better-editions/libraries");
  assert.equal(response.status, 200);
  return readJson(response);
};
const tick = (body: unknown) =>
  api.request("/doujin/better-editions/libraries", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
const start = (body: unknown) =>
  api.request("/doujin/better-editions/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

beforeEach(() => {
  for (const table of [schema.keyValueStore, schema.jobs, schema.jobLogs])
    getDb().delete(table).run();
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        { id: 1, name: "Doujinshi", type: 0, folders: ["/library/doujinshi"] },
        { id: 2, name: "Magazines", type: 0, folders: ["/library/magazines"] },
      ]);
    if (url.endsWith("/api/Series/42"))
      return Response.json({ id: 42, libraryId: 1, name: "Sample Series" });
    throw new Error(`Unexpected network request: ${url}`);
  };
});
afterEach(() => {
  globalThis.fetch = originalFetch;
});
after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("no library is ticked at first, and the ticked libraries are saved and read back", async () => {
  assert.deepEqual(await ticked(), { libraryIds: [] });

  const saved = await tick({ libraryIds: [2, 1, 2] });

  assert.equal(saved.status, 200);
  assert.deepEqual(await readJson(saved), { libraryIds: [2, 1] });
  assert.deepEqual(await ticked(), { libraryIds: [2, 1] });

  // A restart reads them from the database again.
  closeDb();
  assert.deepEqual(await ticked(), { libraryIds: [2, 1] });

  assert.deepEqual(await readJson(await tick({ libraryIds: [] })), {
    libraryIds: [],
  });
  assert.deepEqual(await ticked(), { libraryIds: [] });
});

test("the ticked libraries belong to the Kavita server they were ticked on", async () => {
  await tick({ libraryIds: [1] });

  setKavitaConnection({ baseUrl: "https://other.example", apiKey: "secret" });
  assert.deepEqual(await ticked(), { libraryIds: [] });
  await tick({ libraryIds: [7] });

  setKavitaConnection({ baseUrl: "https://kavita.example/", apiKey: "secret" });
  assert.deepEqual(await ticked(), { libraryIds: [1] });
});

test("ticked libraries that are not a list of library IDs are refused and change nothing", async () => {
  await tick({ libraryIds: [1] });

  for (const body of [
    {},
    { libraryIds: "1" },
    { libraryIds: [0] },
    { libraryIds: [1.5] },
    { libraryIds: ["1"] },
    { libraryIds: Array.from({ length: 201 }, (_, index) => index + 1) },
    { libraryIds: [1], seriesId: 42 },
    [1],
  ]) {
    const response = await tick(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.deepEqual(await readJson(response), {
      error: "libraryIds must be a list of up to 200 Kavita library IDs.",
    });
  }

  assert.deepEqual(await ticked(), { libraryIds: [1] });
});

test("starting a search for libraries queues one Task for all of them and returns the Task reference", async () => {
  const response = await start({ libraryIds: [1, 2] });

  assert.equal(response.status, 202);
  const { id, ...rest } = await readJson(response);
  assert.deepEqual(rest, {});
  const jobs = await readJson(await api.request("/jobs"));
  assert.equal(jobs.length, 1);
  const { job } = await readJson(await api.request(`/jobs/${id}`));
  assert.equal(job.type, "find-better-editions");
  assert.equal(job.status, "queued");
  assert.deepEqual(job.payload.libraryIds, [1, 2]);
  assert.equal(job.payload.searchEverythingAgain, undefined);
});

test("search everything again is passed on to the Task", async () => {
  const { id } = await readJson(
    await start({ libraryIds: [1], searchEverythingAgain: true })
  );

  const { job } = await readJson(await api.request(`/jobs/${id}`));
  assert.equal(job.payload.searchEverythingAgain, true);
});

test("a second search over libraries is refused with a plain reason while one is queued or running", async () => {
  const first = await readJson(await start({ libraryIds: [1] }));

  for (const body of [
    { libraryIds: [1] },
    { libraryIds: [2], searchEverythingAgain: true },
    { seriesId: 42 },
  ]) {
    const second = await start(body);
    assert.equal(second.status, 409, JSON.stringify(body));
    assert.deepEqual(await readJson(second), {
      error:
        "A Better Edition Search is already queued or running. Wait for it to finish, or cancel it, before starting another.",
    });
  }
  assert.equal((await readJson(await api.request("/jobs"))).length, 1);

  // Once the first has settled, another may start.
  await api.request(`/jobs/${first.id}/cancel`, { method: "POST" });
  assert.equal((await start({ libraryIds: [1] })).status, 202);
});

test("a search over libraries is not started for a malformed command or without Kavita", async () => {
  for (const body of [
    { libraryIds: [] },
    { libraryIds: [0] },
    { libraryIds: [1], seriesId: 42 },
  ]) {
    const response = await start(body);
    assert.equal(response.status, 400, JSON.stringify(body));
    assert.equal(typeof (await readJson(response)).error, "string");
  }

  setKavitaConnection({ baseUrl: "", apiKey: "" });
  const unconnected = await start({ libraryIds: [1] });
  assert.equal(unconnected.status, 503);
  assert.deepEqual(await readJson(unconnected), {
    error: "Connect Kavita before searching for better editions.",
  });

  assert.deepEqual(await readJson(await api.request("/jobs")), []);
});
