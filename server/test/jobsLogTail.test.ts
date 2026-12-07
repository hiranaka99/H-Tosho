import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { eq } from "drizzle-orm";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-jobs-log-tail-"));
process.env.HTOSHO_DATA_DIR = dataDir;

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");

initDb();

/** A static running Task; it is never pumped, so its status stays as inserted. */
function runningJob(): number {
  const row = getDb()
    .insert(schema.jobs)
    .values({
      type: "scan-new",
      payloadJson: "{}",
      status: "running",
      stateJson: "{}",
    })
    .run();
  return Number(row.lastInsertRowid);
}

type Detail = {
  job: { id: number; status: string };
  logs: { id: number; jobId: number; message: string }[];
};

async function read(query: string) {
  const response = await api.request(`/jobs/${query}`);
  return {
    status: response.status,
    body: (await response.json()) as Detail & { error?: string },
  };
}

test("without a cursor, a Task's detail returns its full retained log history", async () => {
  const id = runningJob();
  const other = runningJob();
  jobQueue.log(id, "info", "first");
  jobQueue.log(other, "info", "someone else's line");
  jobQueue.log(id, "warn", "second");

  const { status, body } = await read(String(id));
  assert.equal(status, 200);
  assert.equal(body.job.id, id);
  assert.deepEqual(
    body.logs.map((log) => [log.jobId, log.message]),
    [
      [id, "first"],
      [id, "second"],
    ]
  );
});

test("with afterLogId, only this Task's newer entries come back, oldest first", async () => {
  const id = runningJob();
  const other = runningJob();
  jobQueue.log(id, "info", "seen 1");
  jobQueue.log(id, "info", "seen 2");
  const full = await read(String(id));
  const cursor = full.body.logs.at(-1)!.id;

  jobQueue.log(id, "info", "new 1");
  jobQueue.log(other, "info", "another Task's line");
  jobQueue.logBatch(id, [
    { level: "info", message: "new 2" },
    { level: "error", message: "new 3" },
  ]);

  const { status, body } = await read(`${id}?afterLogId=${cursor}`);
  assert.equal(status, 200);
  assert.equal(body.job.id, id);
  assert.deepEqual(
    body.logs.map((log) => log.message),
    ["new 1", "new 2", "new 3"]
  );
  const ids = body.logs.map((log) => log.id);
  assert.ok(ids.every((logId) => logId > cursor));
  assert.deepEqual(
    ids,
    ids.toSorted((a, b) => a - b)
  );
});

test("with a cursor at the newest entry, the tail is empty but the Task is current", async () => {
  const id = runningJob();
  jobQueue.log(id, "info", "only line");
  const full = await read(String(id));
  const cursor = full.body.logs.at(-1)!.id;
  getDb()
    .update(schema.jobs)
    .set({ status: "completed", finishedAt: "2026-12-06T10:00:00.000Z" })
    .where(eq(schema.jobs.id, id))
    .run();

  const { status, body } = await read(`${id}?afterLogId=${cursor}`);
  assert.equal(status, 200);
  assert.deepEqual(body.logs, []);
  assert.equal(body.job.status, "completed");
});

test("afterLogId=0 returns the full history, and a malformed cursor is refused", async () => {
  const id = runningJob();
  jobQueue.log(id, "info", "a");
  jobQueue.log(id, "info", "b");

  const fromStart = await read(`${id}?afterLogId=0`);
  assert.equal(fromStart.status, 200);
  assert.deepEqual(
    fromStart.body.logs.map((log) => log.message),
    ["a", "b"]
  );

  for (const bad of ["abc", "-1", "1.5", ""]) {
    const { status, body } = await read(`${id}?afterLogId=${bad}`);
    assert.equal(status, 400, `afterLogId=${bad}`);
    assert.equal(body.error, "Invalid log cursor");
  }
});
