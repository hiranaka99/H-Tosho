import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import type { Job, JobLog } from "../src/lib/api/jobs.js";
import { jobDetailsQuery, prefetchJobDetails } from "../src/lib/jobDetails.js";
import { queryKeys } from "../src/lib/queryKeys.js";

const task = (id: number, status: Job["status"] = "running"): Job => ({
  id,
  type: "scan-new",
  payload: {},
  status,
  progressCurrent: 0,
  progressTotal: 1,
  result: null,
  errorMessage: null,
  createdAt: "2026-12-06T00:00:00.000Z",
  startedAt: "2026-12-06T00:00:01.000Z",
  finishedAt: status === "running" ? null : "2026-12-06T00:00:09.000Z",
  dismissedAt: null,
});

const line = (id: number, jobId: number, message = `line ${id}`): JobLog => ({
  id,
  jobId,
  level: "info",
  message,
  createdAt: "2026-12-06 00:00:02",
});

/**
 * A stand-in for the server: each Task has a log, and a call with a cursor
 * returns only the newer lines. Records every request it receives.
 */
function fakeServer() {
  const tasks = new Map<number, { job: Job; logs: JobLog[] }>();
  const calls: string[] = [];
  return {
    tasks,
    calls,
    load: {
      job: async (id: number, { afterLogId }: { afterLogId?: number } = {}) => {
        calls.push(afterLogId === undefined ? `${id}` : `${id}>${afterLogId}`);
        const stored = tasks.get(id)!;
        return {
          job: stored.job,
          logs:
            afterLogId === undefined
              ? [...stored.logs]
              : stored.logs.filter((log) => log.id > afterLogId),
        };
      },
    },
  };
}

const messages = (qc: QueryClient, id: number) =>
  qc
    .getQueryData<{ logs: JobLog[] }>(queryKeys.job(id))
    ?.logs.map((log) => log.message);

test("watching an active Task loads its history once, then asks only for newer lines and appends them", async () => {
  const qc = new QueryClient();
  const server = fakeServer();
  server.tasks.set(7, { job: task(7), logs: [line(1, 7), line(2, 7)] });

  await qc.fetchQuery(jobDetailsQuery(qc, 7, undefined, server.load));
  server.tasks.get(7)!.logs.push(line(5, 7), line(6, 7));
  await qc.refetchQueries({ queryKey: queryKeys.job(7) });
  await qc.refetchQueries({ queryKey: queryKeys.job(7) });

  assert.deepEqual(server.calls, ["7", "7>2", "7>6"]);
  assert.deepEqual(messages(qc, 7), ["line 1", "line 2", "line 5", "line 6"]);
  qc.clear();
});

test("prefetching a row warms the inspector's cache, and a Settled Task is not fetched again while fresh", async () => {
  const qc = new QueryClient();
  const server = fakeServer();
  server.tasks.set(3, { job: task(3, "completed"), logs: [line(1, 3)] });

  await prefetchJobDetails(qc, task(3, "completed"), server.load);
  await prefetchJobDetails(qc, task(3, "completed"), server.load);
  // The inspector opening the Task reads the prefetched entry.
  const opened = await qc.fetchQuery(
    jobDetailsQuery(qc, 3, task(3, "completed"), server.load)
  );

  assert.deepEqual(server.calls, ["3"]);
  assert.deepEqual(
    opened.logs.map((log) => log.message),
    ["line 1"]
  );
  qc.clear();
});

test("re-prefetching an active Task within a poll interval reuses the warm entry", async () => {
  const qc = new QueryClient();
  const server = fakeServer();
  server.tasks.set(4, { job: task(4), logs: [line(1, 4)] });

  await prefetchJobDetails(qc, task(4), server.load);
  await prefetchJobDetails(qc, task(4), server.load);

  assert.deepEqual(server.calls, ["4"]);
  qc.clear();
});

test("an empty tail keeps the held lines, and the poll that sees the Task Settle keeps them too", async () => {
  const qc = new QueryClient();
  const server = fakeServer();
  server.tasks.set(5, { job: task(5), logs: [line(1, 5), line(2, 5)] });

  await qc.fetchQuery(jobDetailsQuery(qc, 5, undefined, server.load));
  await qc.refetchQueries({ queryKey: queryKeys.job(5) });
  assert.deepEqual(messages(qc, 5), ["line 1", "line 2"]);

  server.tasks.get(5)!.logs.push(line(3, 5, "done"));
  server.tasks.get(5)!.job = task(5, "completed");
  await qc.refetchQueries({ queryKey: queryKeys.job(5) });

  assert.deepEqual(server.calls, ["5", "5>2", "5>2"]);
  assert.equal(
    qc.getQueryData<{ job: Job }>(queryKeys.job(5))?.job.status,
    "completed"
  );
  assert.deepEqual(messages(qc, 5), ["line 1", "line 2", "done"]);

  // Once Settled, a later refresh reloads the full history instead of tailing.
  await qc.refetchQueries({ queryKey: queryKeys.job(5) });
  assert.deepEqual(server.calls.at(-1), "5");
  assert.deepEqual(messages(qc, 5), ["line 1", "line 2", "done"]);
  qc.clear();
});

test("a tail that overlaps the held lines adds no duplicates", async () => {
  const qc = new QueryClient();
  const server = fakeServer();
  server.tasks.set(6, { job: task(6), logs: [line(1, 6), line(2, 6)] });
  await qc.fetchQuery(jobDetailsQuery(qc, 6, undefined, server.load));

  const overlapping = {
    job: async () => ({
      job: task(6),
      logs: [line(2, 6), line(3, 6)],
    }),
  };
  await qc.fetchQuery({
    ...jobDetailsQuery(qc, 6, undefined, overlapping),
    staleTime: 0,
  });

  assert.deepEqual(messages(qc, 6), ["line 1", "line 2", "line 3"]);
  qc.clear();
});

test("two watched Tasks each tail from their own last line and never mix logs", async () => {
  const qc = new QueryClient();
  const server = fakeServer();
  server.tasks.set(8, { job: task(8), logs: [line(10, 8)] });
  server.tasks.set(9, { job: task(9), logs: [line(11, 9)] });

  await qc.fetchQuery(jobDetailsQuery(qc, 8, undefined, server.load));
  await qc.fetchQuery(jobDetailsQuery(qc, 9, undefined, server.load));
  server.tasks.get(8)!.logs.push(line(12, 8));
  server.tasks.get(9)!.logs.push(line(13, 9));
  await qc.refetchQueries({ queryKey: queryKeys.job(8) });
  await qc.refetchQueries({ queryKey: queryKeys.job(9) });

  assert.deepEqual(server.calls, ["8", "9", "8>10", "9>11"]);
  assert.deepEqual(messages(qc, 8), ["line 10", "line 12"]);
  assert.deepEqual(messages(qc, 9), ["line 11", "line 13"]);
  qc.clear();
});
