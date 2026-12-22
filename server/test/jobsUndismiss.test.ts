import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { asWebApp } from "./helpers/webApp.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-jobs-undismiss-")
);
process.env.HTOSHO_DATA_DIR = dataDir;

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");

initDb();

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

const dismiss = (id: number | string) =>
  api.request(`/jobs/${id}/dismiss`, { method: "POST" });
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

test("only failed and completed-with-warnings tasks can be restored", async () => {
  for (const id of ["bad", "0", "-1", "1.5", "9007199254740992"])
    assert.equal((await restore(id)).status, 400, `id ${id}`);
  assert.equal((await restore(999_999)).status, 404);
  for (const [status, result] of [
    ["queued", null],
    ["running", null],
    ["completed", { processed: 2, warnings: 0, keptProtected: ["title"] }],
    ["cancelled", { warnings: ["Stopped part way"] }],
  ] as const) {
    const id = historyJob(status, { result });
    const before = await read(id);
    assert.equal((await restore(id)).status, 409, status);
    assert.deepEqual(await read(id), before, `${status} task is unchanged`);
  }
});

test("restoring a task requires authentication", async () => {
  const { createApp } = await import("../src/app.js");
  const app = asWebApp(createApp());
  const route = "/api/jobs/1/dismiss";
  assert.equal(
    (await app.request(route, { method: "DELETE" })).status,
    403,
    "setup is required"
  );
  const setup = await app.request("/api/auth/setup", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ username: "test-admin", password: "test-password" }),
  });
  assert.equal(setup.status, 201);
  assert.equal((await app.request(route, { method: "DELETE" })).status, 401);
});
