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

const send = (method: string, url: string) => api.request(url, { method });

test("dismissing, restoring and dismissing all invalidate the Task list", async () => {
  const failed = insertTask("failed");
  insertTask("failed");
  await assertInvalidates("dismiss", () =>
    send("POST", `/jobs/${failed}/dismiss`)
  );
  await assertInvalidates("restore", () =>
    send("DELETE", `/jobs/${failed}/dismiss`)
  );
  await assertInvalidates("dismiss all", () => send("POST", "/jobs/dismiss"));
});

test("retrying and clearing failed Tasks invalidate the Task list", async () => {
  const failed = insertTask("failed");
  const other = insertTask("failed");
  await assertInvalidates("retry", () => send("POST", `/jobs/${failed}/retry`));
  await assertInvalidates("clear one", () => send("DELETE", `/jobs/${other}`));
  await assertInvalidates("clear failed", () => send("DELETE", "/jobs/failed"));
});

test("enqueueing and cancelling a queued Task invalidate the Task list", async () => {
  let id = 0;
  await assertInvalidates("enqueue", () => {
    id = jobQueue.enqueue("match-unmatched", { libraryId: 3 });
  });
  await assertInvalidates("cancel", () => send("POST", `/jobs/${id}/cancel`));
});

test("recorded-state writes outside the queue invalidate the Task list", async () => {
  const { persistMergeState } = await import("../src/merge/stateStore.js");
  const merge = Number(
    getDb()
      .insert(schema.jobs)
      .values({
        type: "merge-series",
        payloadJson: JSON.stringify({ seriesId: 7 }),
        status: "failed",
      })
      .run().lastInsertRowid
  );
  await assertInvalidates("a Protected Merge state update", () =>
    persistMergeState(merge, { sourceFiles: ["/library/Sample/one.cbz"] })
  );
  const task = insertTask("running");
  await assertInvalidates("a context update", () =>
    jobQueue.updateContext(task, { series: [{ id: 5, name: "Sample" }] })
  );
  await assertInvalidates("a progress detail", () =>
    jobQueue.setProgressWithDetail(task, 1, 4, { phase: "matching" })
  );
});

// Registers the queue's handler, so it runs last: earlier Tasks stay unpumped.
test("progress and Settle of a running Task invalidate the Task list", async () => {
  const gate = Promise.withResolvers<void>();
  const running = Promise.withResolvers<void>();
  jobQueue.registerHandler(async () => {
    running.resolve();
    await gate.promise;
    return { ok: true };
  });
  const id = jobQueue.enqueue("match-unmatched", { libraryId: 9 });
  await running.promise;
  await assertInvalidates("progress", () => jobQueue.setProgress(id, 1, 4));
  await assertInvalidates("Settle", async () => {
    const settled = new Promise<void>((resolve) => {
      const stop = jobQueue.onSettled((event) => {
        if (event.id !== id) return;
        stop();
        resolve();
      });
    });
    gate.resolve();
    await settled;
  });
  assert.equal(jobQueue.get(id)?.status, "completed");
});
