import assert from "node:assert/strict";
import { test } from "node:test";
import { hasWarnings, needsAttention } from "../src/contracts/jobAttention.js";

const dismissedAt = "2026-11-29T10:00:00.000Z";
const kept = { processed: 1, keptProtected: ["title"] };

for (const [name, job, expected] of [
  ["failed", { status: "failed" }, true],
  ["dismissed failed", { status: "failed", dismissedAt }, false],
  ["one that only kept Protected Fields", { result: kept }, false],
  [
    "one with a warning alongside kept Protected Fields",
    { result: { ...kept, warnings: 1 } },
    true,
  ],
  [
    "one with dismissed warnings",
    { result: { warnings: 2 }, dismissedAt },
    false,
  ],
] as const)
  test(`a ${name} task ${expected ? "needs" : "does not need"} attention`, () => {
    assert.equal(
      needsAttention({
        status: "completed",
        result: null,
        dismissedAt: null,
        ...job,
      }),
      expected
    );
  });

test("a dismissed task still has its warnings", () => {
  assert.equal(hasWarnings({ processed: 1, warnings: 2 }), true);
});
