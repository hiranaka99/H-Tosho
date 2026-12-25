import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";
import { eq } from "drizzle-orm";
import { readJson } from "./helpers/json.js";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-jobs-settled-")
);
// The DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");
initDb();

beforeEach(() => {
  getDb().delete(schema.jobLogs).run();
  getDb().delete(schema.jobs).run();
  getDb().delete(schema.syncHistory).run();
});

/** A Task row that is never pumped, so it stays exactly as inserted. */
function insertTask(
  status: string,
  extra: { type?: string; payload?: object; state?: object } = {}
): number {
  return Number(
    getDb()
      .insert(schema.jobs)
      .values({
        type: extra.type ?? "match-series",
        payloadJson: JSON.stringify(extra.payload ?? { seriesIds: [5] }),
        stateJson: JSON.stringify(extra.state ?? {}),
        status,
      })
      .run().lastInsertRowid
  );
}

interface ListedTask {
  id: number;
  status: string;
  dismissedAt: string | null;
  result: unknown;
  progressCurrent: number;
  progressDetail?: unknown;
  context?: { series: { id: number; name: string }[] };
}

async function listTasks(): Promise<ListedTask[]> {
  const response = await api.request("/jobs");
  assert.equal(response.status, 200);
  return (await readJson(response)) as ListedTask[];
}

const task = async (id: number) =>
  (await listTasks()).find((listed) => listed.id === id);

test("the shared Task poll retains the latest Better Edition Search through settlement beyond page one", async () => {
  const search = { type: "find-better-editions", payload: { seriesId: 5 } };
  insertTask("completed", search);
  const id = insertTask("running", search);
  const newer = Array.from({ length: 100 }, () =>
    insertTask("completed")
  ).toReversed();
  jobQueue.setProgressWithDetail(id, 3, 10, { phase: "searching" });
  const running = await listTasks();
  assert.deepEqual(
    running.map((row) => row.id),
    [...newer, id]
  );
  assert.equal(running.at(-1)?.progressCurrent, 3);
  getDb()
    .update(schema.jobs)
    .set({ status: "completed" })
    .where(eq(schema.jobs.id, id))
    .run();
  assert.equal((await task(id))?.status, "completed");
  const next = insertTask("queued", search);
  const latest = await listTasks();
  assert.deepEqual(
    latest.map((row) => row.id),
    [next, ...newer.slice(0, 99)]
  );
});

test("polls while an active Task progresses reuse hydrated Settled Tasks", () => {
  const settled = insertTask("completed");
  const active = insertTask("running");
  const first = jobQueue.list(100);
  jobQueue.setProgressWithDetail(active, 3, 10, { phase: "matching" });
  const second = jobQueue.list(100);
  const byId = (jobs: typeof first, id: number) =>
    jobs.find((job) => job.id === id);
  assert.equal(
    byId(second, settled),
    byId(first, settled),
    "the Settled Task is not hydrated again"
  );
  assert.equal(byId(second, active)?.progressCurrent, 3);
  assert.deepEqual(byId(second, active)?.progressDetail, { phase: "matching" });
});

test("dismissing and restoring a Settled Task show in the next poll", async () => {
  const failed = insertTask("failed");
  assert.equal((await task(failed))?.dismissedAt, null);
  const dismissed = await api.request(`/jobs/${failed}/dismiss`, {
    method: "POST",
  });
  assert.equal(dismissed.status, 200);
  assert.match((await task(failed))?.dismissedAt ?? "", /^\d{4}-/);
  await api.request(`/jobs/${failed}/dismiss`, { method: "DELETE" });
  assert.equal((await task(failed))?.dismissedAt, null);
  await api.request("/jobs/dismiss", { method: "POST" });
  assert.match((await task(failed))?.dismissedAt ?? "", /^\d{4}-/);
});

test("clearing failed Tasks removes them from the next poll", async () => {
  const one = insertTask("failed");
  const other = insertTask("failed");
  const kept = insertTask("completed");
  assert.deepEqual(
    (await listTasks()).map((listed) => listed.id),
    [kept, other, one]
  );
  await api.request(`/jobs/${one}`, { method: "DELETE" });
  assert.deepEqual(
    (await listTasks()).map((listed) => listed.id),
    [kept, other]
  );
  await api.request("/jobs/failed", { method: "DELETE" });
  assert.deepEqual(
    (await listTasks()).map((listed) => listed.id),
    [kept]
  );
});

test("recorded-state writes to a Settled Task show in the next poll", async () => {
  const settled = insertTask("completed", {
    payload: { seriesIds: [5] },
    state: { context: { series: [{ id: 5, name: "First name" }] } },
  });
  assert.deepEqual((await task(settled))?.context?.series, [
    { id: 5, name: "First name" },
  ]);
  jobQueue.updateContext(settled, {
    series: [
      { id: 5, name: "Ignored rename" },
      { id: 6, name: "Discovered later" },
    ],
  });
  assert.deepEqual((await task(settled))?.context?.series, [
    { id: 5, name: "First name" },
    { id: 6, name: "Discovered later" },
  ]);
  jobQueue.setProgressWithDetail(settled, 0, 0, { phase: "verified" });
  assert.deepEqual((await task(settled))?.progressDetail, {
    phase: "verified",
  });
  getDb()
    .update(schema.jobs)
    .set({ resultJson: JSON.stringify({ processed: 2 }) })
    .where(eq(schema.jobs.id, settled))
    .run();
  assert.deepEqual((await task(settled))?.result, { processed: 2 });
});

test("a Settled Task named only by id picks up later sync history", async () => {
  const settled = insertTask("completed", { payload: { seriesIds: [41] } });
  assert.deepEqual((await task(settled))?.context?.series, [
    { id: 41, name: "Series #41" },
  ]);
  getDb()
    .insert(schema.syncHistory)
    .values({
      kavitaSeriesId: 41,
      seriesTitle: "Named by history",
      action: "matched",
    })
    .run();
  assert.deepEqual((await task(settled))?.context?.series, [
    { id: 41, name: "Named by history" },
  ]);
});

const manySeries = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    name: `Library title ${index + 1}`,
  }));

interface TaskDetail {
  job: ListedTask & {
    payload: { seriesIds?: number[] };
    context?: { series: { id: number; name: string }[]; seriesCount?: number };
  };
}

async function taskDetail(id: number): Promise<TaskDetail["job"]> {
  const response = await api.request(`/jobs/${id}`);
  assert.equal(response.status, 200);
  return ((await readJson(response)) as TaskDetail).job;
}

test("a large discovered target list is recorded as a sample with its full count", async () => {
  const id = insertTask("running", {
    type: "match-unmatched",
    payload: { libraryId: 3 },
  });
  jobQueue.updateContext(id, { series: manySeries(120), libraryId: 3 });
  const job = await taskDetail(id);
  assert.equal(job.context?.series.length, 50);
  assert.deepEqual(job.context?.series[0], { id: 1, name: "Library title 1" });
  assert.equal(job.context?.seriesCount, 120);
  const stored = JSON.parse(
    getDb().select().from(schema.jobs).where(eq(schema.jobs.id, id)).get()!
      .stateJson
  ) as { context: { series: unknown[]; seriesCount: number } };
  assert.equal(stored.context.series.length, 50, "only the sample is stored");
  assert.equal(stored.context.seriesCount, 120);
});

test("a Task enqueued for many series keeps every target it runs on", async () => {
  const seriesIds = manySeries(80).map((series) => series.id);
  const id = jobQueue.enqueue("match-series", {
    seriesIds,
    context: { series: manySeries(80) },
  });
  const job = await taskDetail(id);
  assert.deepEqual(
    job.payload.seriesIds,
    seriesIds,
    "execution inputs stay whole"
  );
  assert.equal(job.context?.series.length, 50);
  assert.equal(job.context?.seriesCount, 80);
  getDb()
    .update(schema.jobs)
    .set({ status: "failed" })
    .where(eq(schema.jobs.id, id))
    .run();
  const retried = jobQueue.retryJob(id);
  assert.ok(retried);
  const retry = await taskDetail(retried);
  assert.deepEqual(retry.payload.seriesIds, seriesIds);
  assert.equal(retry.context?.series.length, 50);
  assert.equal(retry.context?.seriesCount, 80);
});

test("a later discovery on a sampled Task keeps the full count", async () => {
  const id = insertTask("running", {
    type: "match-unmatched",
    payload: { libraryId: 3 },
  });
  jobQueue.updateContext(id, { series: manySeries(120), libraryId: 3 });
  jobQueue.updateContext(id, {
    series: manySeries(120).slice(100),
    libraryId: 3,
  });
  const job = await taskDetail(id);
  assert.equal(job.context?.series.length, 50);
  assert.equal(job.context?.seriesCount, 120);
});

test("existing history with a full target list stays readable", async () => {
  const id = insertTask("completed", {
    type: "match-unmatched",
    payload: { libraryId: 3 },
    state: { context: { series: manySeries(120), libraryId: 3 } },
  });
  const job = await taskDetail(id);
  assert.equal(job.context?.series.length, 120);
  assert.equal(job.context?.seriesCount, undefined);
  const listed = await task(id);
  assert.equal(listed?.context?.series.length, 120);
});
