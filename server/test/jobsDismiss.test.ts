import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-jobs-dismiss-"));
process.env.HTOSHO_DATA_DIR = dataDir;

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");

initDb();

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

const dismiss = (id: number | string) =>
  api.request(`/jobs/${id}/dismiss`, { method: "POST" });

async function read(id: number) {
  const response = await api.request(`/jobs/${id}`);
  assert.equal(response.status, 200);
  return (await response.json()) as {
    job: Record<string, unknown>;
    logs: { message: string }[];
  };
}

const restore = (id: number | string) =>
  api.request(`/jobs/${id}/dismiss`, { method: "DELETE" });

async function listedDismissedAt(id: number) {
  const listed = (await (await api.request("/jobs")).json()) as {
    id: number;
    dismissedAt: string | null;
  }[];
  return listed.find((job) => job.id === id)?.dismissedAt;
}

const ISO_UTC = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;

test("dismissing a task that completed with warnings records when, and keeps everything else", async () => {
  const id = historyJob("completed", {
    result: { processed: 3, warnings: ["Archive could not be opened"] },
  });
  const before = await read(id);
  assert.equal(before.job.dismissedAt, null);

  const response = await dismiss(id);
  assert.equal(response.status, 200);
  const body = (await response.json()) as { ok: boolean; dismissedAt: string };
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
    const { dismissedAt } = (await response.json()) as { dismissedAt: string };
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
