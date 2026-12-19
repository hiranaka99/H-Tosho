import assert from "node:assert/strict";
import { test } from "node:test";
import { MutationObserver, QueryClient } from "@tanstack/react-query";
import type { Job } from "../src/lib/api/jobs.js";
import { optimisticJobMutation, patchJobCaches } from "../src/lib/jobsQuery.js";

const failedTask = (id: number): Job => ({
  id,
  type: "scan-new",
  payload: {},
  status: "failed",
  progressCurrent: 0,
  progressTotal: 1,
  result: null,
  errorMessage: "Boom",
  createdAt: "2026-11-29T00:00:00.000Z",
  startedAt: null,
  finishedAt: "2026-11-29T00:00:01.000Z",
  dismissedAt: null,
});

const dismissedAt = (qc: QueryClient) =>
  Object.fromEntries(
    (qc.getQueryData<Job[]>(["jobs"]) ?? []).map((job) => [
      job.id,
      job.dismissedAt,
    ])
  );

test("rolling back one dismissal keeps a later overlapping dismissal", () => {
  const qc = new QueryClient();
  qc.setQueryData<Job[]>(["jobs"], [failedTask(1), failedTask(2)]);
  qc.setQueryData(["job", 2], { job: failedTask(2), logs: [] });

  const rollbackFirst = patchJobCaches(qc, [1], { dismissedAt: "A" });
  patchJobCaches(qc, [2], { dismissedAt: "B" });
  rollbackFirst();

  assert.deepEqual(dismissedAt(qc), { 1: null, 2: "B" });
  assert.equal(qc.getQueryData<{ job: Job }>(["job", 2])?.job.dismissedAt, "B");
});

test("rolling back a bulk patch puts every patched task back", () => {
  const qc = new QueryClient();
  qc.setQueryData<Job[]>(
    ["jobs"],
    [failedTask(1), failedTask(2), failedTask(3)]
  );

  const rollback = patchJobCaches(qc, [1, 2, 3], { dismissedAt: "all" });
  rollback();

  assert.deepEqual(dismissedAt(qc), { 1: null, 2: null, 3: null });
});

/** A request the test settles by hand, to overlap two mutations. */
function deferred() {
  let settle!: { resolve: () => void; reject: (error: Error) => void };
  const promise = new Promise<void>((resolve, reject) => {
    settle = { resolve, reject };
  });
  return { promise, ...settle };
}

test("a failed dismissal leaves another in-flight dismissal in place", async () => {
  const qc = new QueryClient();
  qc.setQueryData<Job[]>(["jobs"], [failedTask(1), failedTask(2)]);
  const requests = new Map([
    [1, deferred()],
    [2, deferred()],
  ]);
  const dismiss = () =>
    new MutationObserver(
      qc,
      optimisticJobMutation(qc, {
        mutationKey: ["jobs", "dismiss"],
        mutationFn: (id: number) => requests.get(id)!.promise,
        targets: (id) => [id],
        patch: () => ({ dismissedAt: "now" }),
        errorTitle: "Could not dismiss task",
      })
    );

  const first = dismiss().mutate(1);
  const second = dismiss().mutate(2);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(dismissedAt(qc), { 1: "now", 2: "now" });

  requests.get(1)!.reject(new Error("Unavailable"));
  await first.catch(() => {});

  assert.deepEqual(dismissedAt(qc), { 1: null, 2: "now" });
  requests.get(2)!.resolve();
  await second;
});
