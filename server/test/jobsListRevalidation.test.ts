import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { readJson } from "./helpers/json.js";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-jobs-etag-")
);
// The DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");
initDb();

beforeEach(() => {
  getDb().delete(schema.jobLogs).run();
  getDb().delete(schema.jobs).run();
});

/** A Task row that is never pumped, so it stays exactly as inserted. */
function insertTask(status: string, extra: { resultJson?: string } = {}) {
  return Number(
    getDb()
      .insert(schema.jobs)
      .values({
        type: "match-unmatched",
        payloadJson: JSON.stringify({ libraryId: 1 }),
        status,
        ...extra,
      })
      .run().lastInsertRowid
  );
}

/** The ETag of an unconditional Task list read, after checking how it may be cached. */
async function etagOfTasks(): Promise<string> {
  const response = await api.request("/jobs");
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-cache");
  const etag = response.headers.get("etag");
  assert.match(etag ?? "", /^W\/".+"$/, "the Task list sends a weak ETag");
  return etag ?? "";
}

const poll = (etag: string) =>
  api.request("/jobs", { headers: { "If-None-Match": etag } });

test("an unchanged Task list poll answers 304 with no body", async () => {
  insertTask("completed");
  const etag = await etagOfTasks();
  const reply = await poll(etag);
  assert.equal(reply.status, 304);
  assert.equal(await reply.text(), "");
  assert.equal(reply.headers.get("etag"), etag);
  assert.equal(reply.headers.get("cache-control"), "no-cache");
});

test("a matching validator is answered before the Task list is read", async (t) => {
  insertTask("completed");
  const etag = await etagOfTasks();
  t.mock.method(jobQueue, "list", () => {
    throw new Error("an unchanged poll must not read Task rows");
  });
  assert.equal((await poll(`"other", ${etag}`)).status, 304);
});

test("a stale validator receives the current Task list and its ETag", async () => {
  const first = insertTask("completed");
  const stale = await etagOfTasks();
  const second = insertTask("queued");
  const reply = await poll(stale);
  assert.equal(reply.status, 200);
  const current = reply.headers.get("etag") ?? "";
  assert.notEqual(current, stale);
  const body = (await readJson(reply)) as { id: number }[];
  assert.deepEqual(
    body.map((task) => task.id),
    [second, first]
  );
  assert.equal((await poll(current)).status, 304);
});

/** Assert that `change` makes a Task list ETag taken just before it stale. */
async function assertInvalidates(
  what: string,
  change: () => unknown
): Promise<void> {
  const etag = await etagOfTasks();
  assert.equal((await poll(etag)).status, 304, `unchanged before ${what}`);
  const outcome = await change();
  if (outcome instanceof Response)
    assert.ok(outcome.ok, `${what} succeeds (${outcome.status})`);
  assert.equal((await poll(etag)).status, 200, `${what} changes the list`);
}

test("a Task or sync history write invalidates the Task list", async () => {
  await assertInvalidates("an insert", () => insertTask("failed"));
  const id = insertTask("failed");
  await assertInvalidates("an update", () =>
    api.request(`/jobs/${id}/dismiss`, { method: "POST" })
  );
  await assertInvalidates("a delete", () =>
    api.request(`/jobs/${id}`, { method: "DELETE" })
  );
  // Names series a Task only knows by id.
  await assertInvalidates("a recorded sync", () =>
    getDb()
      .insert(schema.syncHistory)
      .values({ kavitaSeriesId: 5, seriesTitle: "Sample", action: "updated" })
      .run()
  );
});
