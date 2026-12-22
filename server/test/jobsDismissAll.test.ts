import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";
import { settledTask } from "./helpers/waiting.js";
import { asWebApp } from "./helpers/webApp.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-jobs-dismiss-all-")
);
process.env.HTOSHO_DATA_DIR = dataDir;

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");

test("upgrading Task history indexes only undismissed failures and completed warnings", async () => {
  const legacy = new Database(path.join(dataDir, "htosho.db"));
  migrateSchema(legacy);
  legacy.exec(`
    DROP INDEX IF EXISTS idx_jobs_attention;
    ALTER TABLE jobs DROP COLUMN has_warnings;
    DELETE FROM schema_migrations WHERE version = 32;
    INSERT INTO jobs (type, status, result_json, dismissed_at) VALUES
      ('scan-new', 'completed', '{"apply":{"sync":{"errors":["failed"]}}}', NULL),
      ('scan-new', 'failed', NULL, NULL),
      ('scan-new', 'completed', '{"warnings":[],"failed":0}', NULL),
      ('scan-new', 'completed', 'broken', NULL),
      ('scan-new', 'cancelled', '{"warnings":1}', NULL),
      ('scan-new', 'completed', '{"notificationUnknown":true}', 'earlier');
  `);
  legacy.close();
  initDb();
  assert.deepEqual(await (await dismissAll()).json(), { dismissed: 2 });
  assert.match(String((await read(1)).job.dismissedAt), ISO_UTC);
  assert.match(String((await read(2)).job.dismissedAt), ISO_UTC);
  for (const id of [3, 4, 5])
    assert.equal((await read(id)).job.dismissedAt, null);
  assert.equal((await read(6)).job.dismissedAt, "earlier");
  assert.deepEqual(jobQueue.undismiss(6), { ok: true });
  assert.deepEqual(await (await dismissAll()).json(), { dismissed: 1 });
  const db = new Database(path.join(dataDir, "htosho.db"), { readonly: true });
  try {
    const steps = db
      .prepare(
        `EXPLAIN QUERY PLAN UPDATE jobs SET dismissed_at = ?
      WHERE dismissed_at IS NULL AND (status = 'failed' OR (status = 'completed' AND has_warnings = 1))`
      )
      .all("now");
    assert.match(JSON.stringify(steps), /idx_jobs_attention/);
  } finally {
    db.close();
  }
});

test("settling a Task records nested warnings for bulk dismissal", async () => {
  jobQueue.registerHandler(async (job) =>
    job.payload.libraryId === 1
      ? { items: [{ Warning: "Retry" }] }
      : { errors: [] }
  );
  const warning = jobQueue.enqueue("scan-new", { libraryId: 1 });
  const clean = jobQueue.enqueue("scan-new", { libraryId: 2 });
  for (const id of [warning, clean])
    assert.equal(
      (await settledTask(() => jobQueue.get(id))).status,
      "completed"
    );
  assert.deepEqual(await (await dismissAll()).json(), { dismissed: 1 });
  assert.match(String((await read(warning)).job.dismissedAt), ISO_UTC);
  assert.equal((await read(clean)).job.dismissedAt, null);
});

/** A static history row; it is never pumped, so its status stays as inserted. */
function historyJob(
  status: string,
  fields: { result?: unknown; errorMessage?: string } = {}
): number {
  const row = getDb()
    .insert(schema.jobs)
    .values({
      type: "scan-new",
      payloadJson: "{}",
      status,
      resultJson:
        fields.result === undefined ? null : JSON.stringify(fields.result),
      errorMessage: fields.errorMessage ?? null,
      stateJson: "{}",
      finishedAt: "2026-11-29T09:00:00.000Z",
    })
    .run();
  const id = Number(row.lastInsertRowid);
  jobQueue.log(id, "warn", `History for ${status}`);
  return id;
}

const dismissAll = () => api.request("/jobs/dismiss", { method: "POST" });

async function read(id: number) {
  const response = await api.request(`/jobs/${id}`);
  assert.equal(response.status, 200);
  return (await response.json()) as {
    job: Record<string, unknown>;
    logs: { message: string }[];
  };
}

const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

test("Dismiss all dismisses every task that needs attention, including ones outside the loaded list", async () => {
  // Oldest first: these fall outside the 100 most recent rows GET /jobs returns.
  const oldWarnings = Array.from({ length: 30 }, (_, index) =>
    historyJob("completed", { result: { processed: index, warnings: 1 } })
  );
  const oldFailed = historyJob("failed", { errorMessage: "Kavita timed out" });
  const nestedWarning = historyJob("completed", {
    result: { apply: { sync: { errors: ["Cover upload failed"] } } },
  });
  const alreadyDismissed = historyJob("failed", { errorMessage: "Gone" });
  const earlier = (await (
    await api.request(`/jobs/${alreadyDismissed}/dismiss`, { method: "POST" })
  ).json()) as { dismissedAt: string };
  const untouched = [
    historyJob("queued"),
    historyJob("running"),
    historyJob("completed", { result: { processed: 2, warnings: 0 } }),
    historyJob("cancelled", { result: { warnings: ["Stopped part way"] } }),
  ];
  for (let index = 0; index < 110; index++)
    historyJob("completed", { result: { processed: 1 } });
  const recentWarning = historyJob("completed", {
    result: { warnings: ["Archive could not be opened"] },
  });
  const recentFailed = historyJob("failed", { errorMessage: "Disk full" });
  const listed = (await (await api.request("/jobs")).json()) as {
    id: number;
  }[];
  assert.ok(
    !listed.some((job) => job.id === oldFailed),
    "the oldest failure is outside the loaded list"
  );

  const attention = [
    ...oldWarnings,
    oldFailed,
    nestedWarning,
    recentWarning,
    recentFailed,
  ];
  const before = new Map<number, Awaited<ReturnType<typeof read>>>();
  for (const id of [...attention, alreadyDismissed, ...untouched])
    before.set(id, await read(id));

  const response = await dismissAll();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { dismissed: 34 });

  for (const id of attention) {
    const after = await read(id);
    assert.match(String(after.job.dismissedAt), ISO_UTC, `task #${id}`);
    assert.deepEqual(after, {
      job: { ...before.get(id)!.job, dismissedAt: after.job.dismissedAt },
      logs: before.get(id)!.logs,
    });
  }
  assert.equal(
    (await read(alreadyDismissed)).job.dismissedAt,
    earlier.dismissedAt,
    "an earlier dismissal keeps its original time"
  );
  for (const id of untouched)
    assert.deepEqual(await read(id), before.get(id), `task #${id} unchanged`);
});

test("Dismiss all reports nothing dismissed when no task needs attention", async () => {
  const response = await dismissAll();
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { dismissed: 0 });
});

test("Dismiss all requires authentication", async () => {
  const { createApp } = await import("../src/app.js");
  const app = asWebApp(createApp());
  const route = "/api/jobs/dismiss";
  assert.equal(
    (await app.request(route, { method: "POST" })).status,
    403,
    "setup is required"
  );
  const setup = await app.request("/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "test-admin", password: "test-password" }),
  });
  assert.equal(setup.status, 201);
  assert.equal((await app.request(route, { method: "POST" })).status, 401);
});
