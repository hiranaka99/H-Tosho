import { dataDir } from "./helpers/dataDir.js";
import assert from "node:assert/strict";
import path from "node:path";
import { beforeEach, describe, test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";
import { settledTask } from "./helpers/waiting.js";

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");

const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

const dismiss = (id: number | string) =>
  api.request(`/jobs/${id}/dismiss`, { method: "POST" });

const dismissAll = () => api.request("/jobs/dismiss", { method: "POST" });

const restore = (id: number | string) =>
  api.request(`/jobs/${id}/dismiss`, { method: "DELETE" });

async function read(id: number) {
  const response = await api.request(`/jobs/${id}`);
  assert.equal(response.status, 200);
  return (await response.json()) as {
    job: Record<string, unknown>;
    logs: { message: string }[];
  };
}

async function listedDismissedAt(id: number) {
  const listed = (await (await api.request("/jobs")).json()) as {
    id: number;
    dismissedAt: string | null;
  }[];
  return listed.find((job) => job.id === id)?.dismissedAt;
}

/** A static history row; it is never pumped, so its status stays as inserted. */
function historyJob(
  status: string,
  fields: {
    type?: string;
    payload?: unknown;
    result?: unknown;
    errorMessage?: string;
    state?: unknown;
  } = {}
): number {
  const row = getDb()
    .insert(schema.jobs)
    .values({
      type: fields.type ?? "scan-new",
      payloadJson: JSON.stringify(fields.payload ?? {}),
      status,
      resultJson:
        fields.result === undefined ? null : JSON.stringify(fields.result),
      errorMessage: fields.errorMessage ?? null,
      stateJson: JSON.stringify(fields.state ?? {}),
      finishedAt: "2026-11-29T09:00:00.000Z",
    })
    .run();
  const id = Number(row.lastInsertRowid);
  jobQueue.log(id, "warn", `History for ${status}`);
  return id;
}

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

describe("Dismiss all tasks", () => {
  beforeEach(() => {
    initDb();
    getDb().delete(schema.jobLogs).run();
    getDb().delete(schema.jobs).run();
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

  test("Dismiss all dismisses every task that needs attention, including ones outside the loaded list", async () => {
    // Oldest first: these fall outside the 100 most recent rows GET /jobs returns.
    const oldWarnings = Array.from({ length: 30 }, (_, index) =>
      historyJob("completed", { result: { processed: index, warnings: 1 } })
    );
    const oldFailed = historyJob("failed", {
      errorMessage: "Kavita timed out",
    });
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
});

describe("Dismiss and restore individual tasks", () => {
  beforeEach(() => {
    initDb();
    getDb().delete(schema.jobLogs).run();
    getDb().delete(schema.jobs).run();
  });

  test("dismissing a task that completed with warnings records when, and keeps everything else", async () => {
    const id = historyJob("completed", {
      result: { processed: 3, warnings: ["Archive could not be opened"] },
    });
    const before = await read(id);
    assert.equal(before.job.dismissedAt, null);

    const response = await dismiss(id);
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      ok: boolean;
      dismissedAt: string;
    };
    assert.equal(body.ok, true);
    assert.match(body.dismissedAt, ISO_UTC);

    const after = await read(id);
    assert.deepEqual(after, {
      job: { ...before.job, dismissedAt: body.dismissedAt },
      logs: before.logs,
    });
    assert.equal(await listedDismissedAt(id), body.dismissedAt);
  });

  test("failed tasks are dismissed without touching their recovery evidence or error", async () => {
    // Retained Protected Merge evidence that cannot be read blocks permanent removal.
    const merge = historyJob("failed", {
      type: "merge-series",
      payload: { targetDir: "/library/Target", sourceFiles: ["/in/a.cbz"] },
      state: { mergeProtection: "unreadable evidence" },
      errorMessage: "Merge stopped before publishing",
    });
    assert.equal(
      (await api.request(`/jobs/${merge}`, { method: "DELETE" })).status,
      409,
      "the failed Protected Merge cannot be removed from history"
    );
    const restoreTask = historyJob("failed", {
      type: "restore-metadata",
      payload: { seriesId: 11, planId: "approved-plan" },
      errorMessage: "Metadata changed after preview; review required",
    });
    for (const id of [merge, restoreTask]) {
      // The read includes status, result, error, hydrated state and logs.
      const before = await read(id);
      const response = await dismiss(id);
      assert.equal(response.status, 200);
      const { dismissedAt } = (await response.json()) as {
        dismissedAt: string;
      };
      assert.match(dismissedAt, ISO_UTC);
      assert.deepEqual(await read(id), {
        job: { ...before.job, dismissedAt },
        logs: before.logs,
      });
    }
    assert.equal(
      (await api.request(`/jobs/${merge}`, { method: "DELETE" })).status,
      409,
      "dismissal leaves the Protected Merge evidence guard in place"
    );
  });

  test("dismissing an already-dismissed task succeeds with its original time", async () => {
    const id = historyJob("failed", { errorMessage: "Kavita was unreachable" });
    const first = (await (await dismiss(id)).json()) as { dismissedAt: string };
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await dismiss(id);
    assert.equal(again.status, 200);
    assert.deepEqual(await again.json(), {
      ok: true,
      dismissedAt: first.dismissedAt,
    });
    assert.equal((await read(id)).job.dismissedAt, first.dismissedAt);
  });

  test("restoring a dismissed task clears its dismissal and keeps everything else", async () => {
    const warned = historyJob("completed", {
      result: { processed: 3, warnings: ["Archive could not be opened"] },
    });
    const failed = historyJob("failed", {
      errorMessage: "Kavita was unreachable",
    });
    for (const id of [warned, failed]) {
      const undismissed = await read(id);
      assert.equal((await dismiss(id)).status, 200);
      assert.notEqual((await read(id)).job.dismissedAt, null);

      const response = await restore(id);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
      assert.deepEqual(await read(id), undismissed);
      assert.equal(await listedDismissedAt(id), null);
    }
  });

  test("restoring a task that is not dismissed succeeds and changes nothing", async () => {
    const id = historyJob("completed", { result: { warnings: 2 } });
    const before = await read(id);
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await restore(id);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { ok: true });
    }
    assert.deepEqual(await read(id), before);
  });

  for (const [verb, act] of [
    ["dismissed", dismiss],
    ["restored", restore],
  ] as const)
    test(`only failed and completed-with-warnings tasks can be ${verb}`, async () => {
      for (const id of ["bad", "0", "-1", "1.5", "9007199254740992"])
        assert.equal((await act(id)).status, 400, `id ${id}`);
      assert.equal((await act(999_999)).status, 404);
      for (const [status, result] of [
        ["queued", null],
        ["running", null],
        ["completed", { processed: 2, warnings: 0, keptProtected: ["title"] }],
        ["cancelled", { warnings: ["Stopped part way"] }],
      ] as const) {
        const id = historyJob(status, { result });
        const before = await read(id);
        assert.equal((await act(id)).status, 409, status);
        assert.deepEqual(await read(id), before, `${status} task is unchanged`);
      }
    });

  test("retrying a dismissed failed task starts a new, undismissed attempt", async () => {
    jobQueue.registerHandler(async () => {
      throw new Error("still failing");
    });
    const original = jobQueue.enqueue("scan-new", { libraryId: 3 });
    for (let i = 0; jobQueue.get(original)?.status !== "failed"; i++) {
      assert.ok(i < 500, "the original attempt fails");
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    const { dismissedAt } = (await (await dismiss(original)).json()) as {
      dismissedAt: string;
    };
    const retried = await api.request(`/jobs/${original}/retry`, {
      method: "POST",
    });
    assert.equal(retried.status, 200);
    const { id } = (await retried.json()) as { id: number };
    assert.equal((await read(id)).job.dismissedAt, null);
    assert.equal((await read(original)).job.dismissedAt, dismissedAt);
  });
});
