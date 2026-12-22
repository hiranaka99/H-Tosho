import assert from "node:assert/strict";
import { test } from "node:test";
import type { Job } from "../src/lib/api/jobs";
import {
  hasWarnings,
  needsAttention,
} from "../../server/src/contracts/jobAttention.js";

const applyJob = (result: unknown): Job => ({
  id: 1,
  type: "apply-series",
  payload: {},
  status: "completed",
  progressCurrent: 1,
  progressTotal: 1,
  result,
  errorMessage: null,
  createdAt: "2026-11-29T00:00:00.000Z",
  startedAt: null,
  finishedAt: "2026-11-29T00:00:01.000Z",
  dismissedAt: null,
});

test("an apply that only kept Protected Fields is completed, not needing attention", () => {
  assert.equal(
    needsAttention(
      applyJob({
        processed: 1,
        matched: 1,
        failed: 0,
        pushed: ["summary"],
        keptProtected: ["title", "cover"],
      })
    ),
    false
  );
});

test("an apply with a real warning still needs attention alongside kept Protected Fields", () => {
  assert.equal(
    needsAttention(
      applyJob({
        processed: 1,
        matched: 1,
        failed: 0,
        warnings: 1,
        keptProtected: ["title"],
      })
    ),
    true
  );
});

test("a dismissed warning task no longer needs attention but still has warnings", () => {
  const job = {
    ...applyJob({ processed: 1, warnings: 2 }),
    dismissedAt: "2026-11-29T10:00:00.000Z",
  };
  assert.equal(needsAttention(job), false);
  assert.equal(hasWarnings(job.result), true);
});

test("a dismissed failed task no longer needs attention", () => {
  const failed: Job = {
    ...applyJob(null),
    status: "failed",
    errorMessage: "Kavita refused the update",
  };
  assert.equal(needsAttention(failed), true);
  assert.equal(
    needsAttention({ ...failed, dismissedAt: "2026-11-29T10:00:00.000Z" }),
    false
  );
});
