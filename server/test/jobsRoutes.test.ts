import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { after, beforeEach, describe, it, test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { isJobType } from "../src/contracts/jobs.js";
import { readJson, sendJson } from "./helpers/json.js";
import { settledTask } from "./helpers/waiting.js";

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { api } = await import("../src/routes/api.js");
initDb();

const originalFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = originalFetch;
});

function clearJobTables() {
  getDb().delete(schema.jobLogs).run();
  getDb().delete(schema.jobs).run();
  getDb().delete(schema.syncHistory).run();
}

/** A Task row that is never pumped, so it stays exactly as inserted. */
function insertRevalidationTask(
  status: string,
  extra: { resultJson?: string } = {}
) {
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

const pollTasks = (etag: string) =>
  api.request("/jobs", { headers: { "If-None-Match": etag } });

/** Assert that `change` makes a Task list ETag taken just before it stale. */
async function assertInvalidates(
  what: string,
  change: () => unknown
): Promise<void> {
  const etag = await etagOfTasks();
  assert.equal((await pollTasks(etag)).status, 304, `unchanged before ${what}`);
  const outcome = await change();
  if (outcome instanceof Response)
    assert.ok(outcome.ok, `${what} succeeds (${outcome.status})`);
  assert.equal((await pollTasks(etag)).status, 200, `${what} changes the list`);
}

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

/** A Task row that is never pumped, so it stays exactly as inserted. */
function insertSettledTask(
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

const manySeries = (count: number) =>
  Array.from({ length: count }, (_, index) => ({
    id: index + 1,
    name: `Library title ${index + 1}`,
  }));

// Static rows are never pumped, so statuses stay exactly as inserted.
const insertRetryJob = (
  status: string,
  payload: Record<string, unknown>
): number => {
  const res = getDb()
    .insert(schema.jobs)
    .values({
      type: "match-unmatched",
      payloadJson: JSON.stringify(payload),
      status,
    })
    .run();
  return Number(res.lastInsertRowid);
};

function historyJob(status: string, result?: unknown): number {
  const row = getDb()
    .insert(schema.jobs)
    .values({
      type: "scan-new",
      status,
      resultJson: result === undefined ? null : JSON.stringify(result),
    })
    .run();
  const id = Number(row.lastInsertRowid);
  jobQueue.log(id, "info", `History for ${status}`);
  return id;
}

function insertStaticJob(status: string): number {
  const res = getDb()
    .insert(schema.jobs)
    .values({ type: "scan-new", payloadJson: "{}", status })
    .run();
  return Number(res.lastInsertRowid);
}

describe("Task list revalidation", () => {
  beforeEach(clearJobTables);

  test("an unchanged Task list poll answers 304 with no body", async () => {
    insertRevalidationTask("completed");
    const etag = await etagOfTasks();
    const reply = await pollTasks(etag);
    assert.equal(reply.status, 304);
    assert.equal(await reply.text(), "");
    assert.equal(reply.headers.get("etag"), etag);
    assert.equal(reply.headers.get("cache-control"), "no-cache");
  });

  test("a matching validator is answered before the Task list is read", async (t) => {
    insertRevalidationTask("completed");
    const etag = await etagOfTasks();
    t.mock.method(jobQueue, "list", () => {
      throw new Error("an unchanged poll must not read Task rows");
    });
    assert.equal((await pollTasks(`"other", ${etag}`)).status, 304);
  });

  test("a stale validator receives the current Task list and its ETag", async () => {
    const first = insertRevalidationTask("completed");
    const stale = await etagOfTasks();
    const second = insertRevalidationTask("queued");
    const reply = await pollTasks(stale);
    assert.equal(reply.status, 200);
    const current = reply.headers.get("etag") ?? "";
    assert.notEqual(current, stale);
    const body = (await readJson(reply)) as { id: number }[];
    assert.deepEqual(
      body.map((task) => task.id),
      [second, first]
    );
    assert.equal((await pollTasks(current)).status, 304);
  });

  test("a Task or sync history write invalidates the Task list", async () => {
    await assertInvalidates("an insert", () =>
      insertRevalidationTask("failed")
    );
    const id = insertRevalidationTask("failed");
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
});

describe("Task log tail", () => {
  beforeEach(clearJobTables);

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
});

describe("Task settled cache", () => {
  beforeEach(clearJobTables);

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
    insertSettledTask("completed", search);
    const id = insertSettledTask("running", search);
    const newer = Array.from({ length: 100 }, () =>
      insertSettledTask("completed")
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
    const next = insertSettledTask("queued", search);
    const latest = await listTasks();
    assert.deepEqual(
      latest.map((row) => row.id),
      [next, ...newer.slice(0, 99)]
    );
  });

  test("polls while an active Task progresses reuse hydrated Settled Tasks", () => {
    const settled = insertSettledTask("completed");
    const active = insertSettledTask("running");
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
    assert.deepEqual(byId(second, active)?.progressDetail, {
      phase: "matching",
    });
  });

  test("dismissing and restoring a Settled Task show in the next poll", async () => {
    const failed = insertSettledTask("failed");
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

  test("recorded-state writes to a Settled Task show in the next poll", async () => {
    const settled = insertSettledTask("completed", {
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
    const settled = insertSettledTask("completed", {
      payload: { seriesIds: [41] },
    });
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

  interface TaskDetail {
    job: ListedTask & {
      payload: { seriesIds?: number[] };
      context?: {
        series: { id: number; name: string }[];
        seriesCount?: number;
      };
    };
  }

  async function taskDetail(id: number): Promise<TaskDetail["job"]> {
    const response = await api.request(`/jobs/${id}`);
    assert.equal(response.status, 200);
    return ((await readJson(response)) as TaskDetail).job;
  }

  test("a large discovered target list is recorded as a sample with its full count", async () => {
    const id = insertSettledTask("running", {
      type: "match-unmatched",
      payload: { libraryId: 3 },
    });
    jobQueue.updateContext(id, { series: manySeries(120), libraryId: 3 });
    const job = await taskDetail(id);
    assert.equal(job.context?.series.length, 50);
    assert.deepEqual(job.context?.series[0], {
      id: 1,
      name: "Library title 1",
    });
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
    const id = insertSettledTask("running", {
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
    const id = insertSettledTask("completed", {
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
});

// Placed last because retry tests register a queue handler that pumps queued rows.
describe("Task retry and failed clearing", () => {
  beforeEach(clearJobTables);

  test("retryJob copies a failed job into a NEW queued job with the same payload", async () => {
    let attempts = 0;
    jobQueue.registerHandler(async (job) => {
      // Fail once (the original), succeed on the retry.
      if (attempts++ === 0) throw new Error("intentional failure");
      return { echoed: job.payload.libraryId };
    });

    const originalId = jobQueue.enqueue("scan-new", { libraryId: 42 });
    const original = await settledTask(() => jobQueue.get(originalId));
    assert.equal(original.status, "failed");

    const newId = jobQueue.retryJob(originalId);
    assert.ok(newId !== null);
    assert.notEqual(newId, originalId);

    const retried = jobQueue.get(newId!)!;
    assert.equal(retried.type, "scan-new");
    assert.equal(retried.payload.libraryId, 42);
    assert.deepEqual(retried.context, original.context);
    // The original stays as history (still failed, untouched).
    assert.equal(jobQueue.get(originalId)!.status, "failed");

    // The retry actually runs and completes through the normal pump.
    const settled = await settledTask(() => jobQueue.get(newId));
    assert.equal(settled.status, "completed");
    assert.deepEqual(settled.result, { echoed: 42 });
  });

  test("retryJob rejects missing and non-failed jobs", async () => {
    assert.equal(jobQueue.retryJob(999_999), null, "missing job");

    const runningId = insertRetryJob("running", { libraryId: 7 });
    const completedId = insertRetryJob("completed", { libraryId: 7 });
    const cancelledId = insertRetryJob("cancelled", { libraryId: 7 });
    assert.equal(jobQueue.retryJob(runningId), null, "running job");
    assert.equal(jobQueue.retryJob(completedId), null, "completed job");
    assert.equal(jobQueue.retryJob(cancelledId), null, "cancelled job");
  });

  test("POST /api/jobs/:id/retry returns the new id; non-retryable gets 409", async () => {
    const failedId = insertRetryJob("failed", { libraryId: 7 });

    const res = await api.request(`/jobs/${failedId}/retry`, {
      method: "POST",
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { ok: boolean; id: number };
    assert.equal(body.ok, true);
    assert.ok(body.id > failedId);
    const retried = await settledTask(() => jobQueue.get(body.id));
    assert.equal(retried.type, "match-unmatched");
    assert.equal(retried.status, "completed");

    const missing = await api.request("/jobs/999999/retry", { method: "POST" });
    assert.equal(missing.status, 409);

    const bad = await api.request("/jobs/not-a-number/retry", {
      method: "POST",
    });
    assert.equal(bad.status, 400);
  });

  test("DELETE /jobs/:id removes only a failed job and its logs", async () => {
    const failed = historyJob("failed");
    const retained = historyJob("completed");
    const response = await api.request(`/jobs/${failed}`, { method: "DELETE" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { removed: 1 });
    assert.equal(jobQueue.get(failed), null);
    assert.deepEqual(jobQueue.logs(failed), []);
    assert.ok(jobQueue.get(retained));
    assert.equal(jobQueue.logs(retained).length, 1);
    assert.equal(
      (await api.request(`/jobs/${failed}`, { method: "DELETE" })).status,
      404
    );
    for (const id of ["bad", "0", "-1", "1.5", "9007199254740992"]) {
      assert.equal(
        (await api.request(`/jobs/${id}`, { method: "DELETE" })).status,
        400
      );
    }
  });

  test("failed-job clearing rejects queued, running, completed, warning, and cancelled rows", async () => {
    for (const status of ["queued", "running", "completed", "cancelled"]) {
      const id = historyJob(status, { warnings: ["Keep this warning"] });
      assert.equal(await jobQueue.clearFailed(id), 0);
      assert.equal(
        (await api.request(`/jobs/${id}`, { method: "DELETE" })).status,
        409
      );
      assert.equal(jobQueue.get(id)?.status, status);
      assert.equal(jobQueue.logs(id).length, 1);
    }
  });

  test("bulk clearing includes failed jobs beyond loaded history and preserves other statuses", async () => {
    const oldFailure = historyJob("failed");
    const completed = Array.from({ length: 105 }, () =>
      historyJob("completed")
    );
    assert.equal(
      jobQueue.list(100).some((job) => job.id === oldFailure),
      false
    );
    const db = getDb();
    const failedIds = db
      .select()
      .from(schema.jobs)
      .all()
      .filter((job) => job.status === "failed")
      .map((job) => job.id);
    const keptJobs = db
      .select()
      .from(schema.jobs)
      .all()
      .filter((job) => job.status !== "failed");
    const keptLogs = db
      .select()
      .from(schema.jobLogs)
      .all()
      .filter((log) => !failedIds.includes(log.jobId));
    const response = await api.request("/jobs/failed", { method: "DELETE" });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { removed: failedIds.length });
    assert.deepEqual(db.select().from(schema.jobs).all(), keptJobs);
    assert.deepEqual(db.select().from(schema.jobLogs).all(), keptLogs);
    for (const id of completed)
      assert.equal(jobQueue.get(id)?.status, "completed");
    assert.deepEqual(
      await (await api.request("/jobs/failed", { method: "DELETE" })).json(),
      { removed: 0 }
    );
  });

  test("failed-job clearing rolls log removal back if history deletion fails", async () => {
    const id = historyJob("failed");
    const db = getDb();
    db.run(
      sql`CREATE TRIGGER reject_job_delete BEFORE DELETE ON jobs BEGIN SELECT RAISE(ABORT, 'test rollback'); END`
    );
    try {
      await assert.rejects(jobQueue.clearFailed(id), /test rollback/);
      assert.equal(jobQueue.get(id)?.status, "failed");
      assert.equal(jobQueue.logs(id).length, 1);
    } finally {
      db.run(sql`DROP TRIGGER reject_job_delete`);
    }
  });
});

describe("Task request validation and queue state", () => {
  beforeEach(clearJobTables);

  it("rejects unsupported job types before enqueueing", async () => {
    assert.equal(isJobType("scan-new"), true);
    assert.equal(isJobType("not-a-job"), false);
    const res = await sendJson(api, "POST", "/jobs", { type: "not-a-job" });
    assert.equal(res.status, 400);
  });

  it("active() includes queued and running jobs", () => {
    const q = insertStaticJob("queued");
    const r = insertStaticJob("running");
    insertStaticJob("completed");
    const ids = jobQueue.active().map((j) => j.id);
    assert.ok(ids.includes(q));
    assert.ok(ids.includes(r));
  });

  it("cancel of a finished job returns false", () => {
    const id = insertStaticJob("completed");
    assert.equal(jobQueue.cancel(id), false);
  });
});
