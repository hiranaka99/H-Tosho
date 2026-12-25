import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import { eq } from "drizzle-orm";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-queue-scans-"));
process.env.HTOSHO_DATA_DIR = dataDir;

const { initDb, getDb, schema } = await import("../src/db/index.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { KavitaClient } = await import("../src/kavita/client.js");
const { waitForScan } = await import("../src/kavita/scans.js");

initDb();
const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("job logs return the newest lines oldest-first, and active-type checks need no hydration", () => {
  const id = jobQueue.enqueue("refresh-matched", {});
  getDb()
    .update(schema.jobs)
    .set({ status: "running" })
    .where(eq(schema.jobs.id, id))
    .run();
  assert.equal(jobQueue.hasActiveType("refresh-matched"), true);
  assert.equal(jobQueue.hasActiveType("scan-matchable"), false);
  for (let index = 0; index < 2100; index++)
    jobQueue.log(id, "info", `line ${index}`);
  const logs = jobQueue.logs(id);
  assert.equal(logs.length, 2000);
  assert.equal(logs.at(-1)!.message, "line 2099");
  assert.ok(
    logs.every((log, index) => index === 0 || log.id > logs[index - 1].id)
  );
  assert.equal(
    jobQueue
      .logs(id, { limit: 3 })
      .map((log) => log.message)
      .join(","),
    "line 2097,line 2098,line 2099"
  );
  getDb()
    .update(schema.jobs)
    .set({ status: "completed" })
    .where(eq(schema.jobs.id, id))
    .run();
  assert.equal(jobQueue.hasActiveType("refresh-matched"), false);
});

test("isTaskRunning settles on the first running answer and remembers a legacy-only server", async () => {
  const requests: string[] = [];
  const stalled = Promise.withResolvers<Response>();
  globalThis.fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("methodName=ScanLibrary&queue=default"))
      return Response.json(true);
    return stalled.promise;
  };
  const client = new KavitaClient("https://kavita.example", "secret");
  assert.equal(
    await client.isTaskRunning(),
    true,
    "one running scan answers without waiting for slower calls"
  );
  assert.equal(requests.length, 6);
  stalled.resolve(Response.json(false));

  requests.length = 0;
  let bare = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.includes("methodName="))
      return new Response("The methodName field is required.", { status: 400 });
    bare++;
    return Response.json(bare < 3);
  };
  const legacy = new KavitaClient("https://kavita.example", "secret");
  assert.equal(await legacy.isTaskRunning(), true);
  assert.equal(requests.length, 7);
  assert.equal(await legacy.isTaskRunning(), true);
  assert.equal(
    requests.length,
    8,
    "a pre-0.9.1 server is asked only the bare call afterwards"
  );
  assert.equal(await legacy.isTaskRunning(), false);

  requests.length = 0;
  globalThis.fetch = async (input) => {
    const url = String(input);
    requests.push(url);
    if (!url.includes("methodName="))
      return new Response("The methodName field is required.", { status: 400 });
    return Response.json(false);
  };
  assert.equal(
    await legacy.isTaskRunning(),
    false,
    "an upgraded server returns to scoped calls"
  );
  assert.equal(requests.length, 7);
});

/** A simulated clock for waitForScan: sleeping advances time instantly. */
function scanClock() {
  let t = 0;
  const sleeps: number[] = [];
  return {
    sleeps,
    elapsed: () => t,
    now: () => t,
    sleep: async (ms: number) => {
      sleeps.push(ms);
      t += ms;
    },
  };
}

test("scan polling ramps up before the grace window and backs off exponentially after it", async () => {
  const clock = scanClock();
  const outcome = await waitForScan(
    { isTaskRunning: async () => true },
    {
      deadline: 55_251,
      pollMs: 5_000,
      graceMs: 15_000,
      now: clock.now,
      sleep: clock.sleep,
    }
  );
  assert.equal(outcome, "timed-out");
  assert.deepEqual(
    clock.sleeps.slice(0, 10),
    [500, 1_000, 2_000, 3_000, 5_000, 5_000, 5_000, 7_500, 11_250, 15_000]
  );
});

test("a fast scan settles within seconds once Kavita is idle and the early check confirms it", async () => {
  const clock = scanClock();
  let statusCalls = 0;
  const checkedAt: number[] = [];
  const outcome = await waitForScan(
    {
      isTaskRunning: async () => {
        statusCalls++;
        return false;
      },
    },
    {
      deadline: 60_000,
      pollMs: 5_000,
      graceMs: 15_000,
      verify: async () => {
        checkedAt.push(clock.elapsed());
        return true;
      },
      now: clock.now,
      sleep: clock.sleep,
    }
  );
  assert.equal(outcome, "completed");
  assert.ok(clock.elapsed() >= 1_000 && clock.elapsed() <= 3_000);
  assert.ok(statusCalls <= 3, `${statusCalls} status calls`);
  assert.deepEqual(checkedAt, [clock.elapsed()]);
});

test("the early check never runs while Kavita reports a running task", async () => {
  const clock = scanClock();
  let checks = 0;
  const outcome = await waitForScan(
    { isTaskRunning: async () => true },
    {
      deadline: 30_000,
      pollMs: 5_000,
      graceMs: 15_000,
      verify: async () => {
        checks++;
        return true;
      },
      now: clock.now,
      sleep: clock.sleep,
    }
  );
  assert.equal(outcome, "timed-out");
  assert.equal(checks, 0);
});

test("a scan the early check cannot confirm still waits out the grace window", async () => {
  const clock = scanClock();
  let checks = 0;
  const outcome = await waitForScan(
    { isTaskRunning: async () => false },
    {
      deadline: 60_000,
      pollMs: 5_000,
      graceMs: 15_000,
      verify: async () => {
        checks++;
        if (checks === 2) throw new Error("chapters unavailable");
        return false;
      },
      now: clock.now,
      sleep: clock.sleep,
    }
  );
  assert.equal(outcome, "completed");
  assert.ok(clock.elapsed() >= 15_000);
  assert.ok(checks >= 2);
});

test("cancellation during the early check stops the wait", async () => {
  const clock = scanClock();
  let cancelled = false;
  await assert.rejects(
    waitForScan(
      { isTaskRunning: async () => false },
      {
        deadline: 60_000,
        pollMs: 5_000,
        graceMs: 15_000,
        verify: async () => {
          cancelled = true;
          return true;
        },
        checkCancelled: () => {
          if (cancelled) throw new Error("cancelled");
        },
        now: clock.now,
        sleep: clock.sleep,
      }
    ),
    /cancelled/
  );
});

test("a batched log write keeps its entries in order and commits all or none", () => {
  const id = jobQueue.enqueue("refresh-matched", {});
  jobQueue.log(id, "info", "before");
  jobQueue.logBatch(id, [
    { level: "warn", message: "first" },
    { level: "info", message: "second" },
    { level: "success", message: "third" },
  ]);
  jobQueue.logBatch(id, []);
  assert.deepEqual(
    jobQueue.logs(id).map((log) => [log.level, log.message]),
    [
      ["info", "Job enqueued: refresh-matched"],
      ["info", "before"],
      ["warn", "first"],
      ["info", "second"],
      ["success", "third"],
    ]
  );
  assert.throws(() =>
    jobQueue.logBatch(id, [
      { level: "info", message: "kept only with the rest" },
      { level: "info", message: null as unknown as string },
    ])
  );
  assert.equal(
    jobQueue.logs(id).at(-1)!.message,
    "third",
    "a failed batch writes none of its entries"
  );
});

test("a progress report stores the Task's counts and detail together, all or none", () => {
  const id = jobQueue.enqueue("refresh-matched", {});
  const report = { lanes: [{ source: "hitomi", artistsDone: 1 }] };
  jobQueue.setProgressWithDetail(id, 1, 4, report);
  const stored = jobQueue.get(id)!;
  assert.deepEqual(
    [stored.progressCurrent, stored.progressTotal, stored.progressDetail],
    [1, 4, report]
  );

  // A detail that cannot be stored must not leave new counts beside old detail.
  assert.throws(() =>
    jobQueue.setProgressWithDetail(id, 2, 4, { newFinds: 1n })
  );
  const kept = jobQueue.get(id)!;
  assert.deepEqual(
    [kept.progressCurrent, kept.progressTotal, kept.progressDetail],
    [1, 4, report],
    "a failed report changes neither the counts nor the detail"
  );
});
