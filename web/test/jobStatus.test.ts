import assert from "node:assert/strict";
import { test } from "node:test";
import type { Job } from "../src/lib/api";
import { needsAttention } from "../src/lib/jobStatus.js";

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
