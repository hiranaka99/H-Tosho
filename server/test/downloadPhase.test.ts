import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DOWNLOAD_ACTIONS,
  downloadActions,
  downloadNeedsAttention,
  downloadState,
  isSettled,
  movesOnItsOwn,
  type DownloadAction,
  type DownloadErrorCode,
  type DownloadPhase,
  type DownloadStatus,
} from "../src/contracts/downloads.js";

/** A stored download, as the engine reads it, with every field the phase depends on. */
function stored(
  status: DownloadStatus,
  overrides: {
    errorCode?: DownloadErrorCode | null;
    retryAt?: string | null;
    phase?: "resolving" | "downloading" | "packing" | null;
    progressTotal?: number;
  } = {}
) {
  return {
    status,
    errorCode: overrides.errorCode ?? null,
    retryAt: overrides.retryAt ?? null,
    retryCount: overrides.retryAt ? 1 : 0,
    phase: overrides.phase ?? null,
    progressTotal: overrides.progressTotal ?? 0,
  };
}

const LATER = "2026-12-04T10:00:00.000Z";

/** Stored combinations and their Download Phase, written out from the glossary. */
const PHASES: [string, ReturnType<typeof stored>, string][] = [
  ["queued", stored("queued"), "queued"],
  [
    "queued with a stale engine phase",
    stored("queued", { phase: "downloading", progressTotal: 24 }),
    "queued",
  ],
  [
    "paused mid-download",
    stored("paused", { phase: "downloading", progressTotal: 24 }),
    "paused",
  ],
  ["paused before its page count was known", stored("paused"), "paused"],
  ["claimed, nothing reported yet", stored("downloading"), "resolving"],
  ["resolving", stored("downloading", { phase: "resolving" }), "resolving"],
  [
    "resolving with a page count",
    stored("downloading", { phase: "resolving", progressTotal: 24 }),
    "resolving",
  ],
  [
    "downloading pages",
    stored("downloading", { phase: "downloading", progressTotal: 24 }),
    "downloading",
  ],
  [
    "downloading, page count unknown",
    stored("downloading", { phase: "downloading" }),
    "resolving",
  ],
  [
    "packing",
    stored("downloading", { phase: "packing", progressTotal: 24 }),
    "packing",
  ],
  [
    "packing a gallery with no counted pages",
    stored("downloading", { phase: "packing" }),
    "packing",
  ],
  ["failed for good", stored("failed", { errorCode: "network" }), "failed"],
  ["failed with no code", stored("failed"), "failed"],
  [
    "failed, retry scheduled",
    stored("failed", { errorCode: "network", retryAt: LATER }),
    "retry-wait",
  ],
  ["cancelled", stored("failed", { errorCode: "cancelled" }), "cancelled"],
  [
    "cancelled with a deadline left over",
    stored("failed", { errorCode: "cancelled", retryAt: LATER }),
    "cancelled",
  ],
  [
    "paused with a retry deadline left over",
    stored("paused", { errorCode: "network", retryAt: LATER }),
    "paused",
  ],
  [
    "queued again after a cancel",
    stored("queued", { errorCode: "cancelled" }),
    "queued",
  ],
  [
    "downloading again with a retry deadline left over",
    stored("downloading", {
      errorCode: "network",
      retryAt: LATER,
      phase: "downloading",
      progressTotal: 24,
    }),
    "downloading",
  ],
  [
    "completed after an earlier cancel",
    stored("completed", { errorCode: "cancelled", progressTotal: 24 }),
    "completed",
  ],
  ["completed", stored("completed", { progressTotal: 24 }), "completed"],
  [
    "completed with a stale packing phase",
    stored("completed", { phase: "packing", progressTotal: 24 }),
    "completed",
  ],
];

test("every stored combination has exactly one Download Phase", () => {
  for (const [name, task, phase] of PHASES)
    assert.equal(downloadState(task).type, phase, name);
});

test("a scheduled retry keeps its deadline and attempt count", () => {
  assert.deepEqual(
    downloadState(stored("failed", { errorCode: "network", retryAt: "later" })),
    { type: "retry-wait", retryAt: "later", retryCount: 1 }
  );
});

/** What the user may do in each phase, written out from the agreed rule. */
const ACTIONS: Record<DownloadPhase, DownloadAction[]> = {
  queued: ["pause", "cancel"],
  resolving: ["pause", "cancel"],
  downloading: ["pause", "cancel"],
  packing: [],
  paused: ["resume", "cancel"],
  "retry-wait": ["cancel", "retry"],
  failed: ["retry"],
  cancelled: ["retry"],
  completed: ["retry"],
};

test("each phase allows exactly the actions the server accepts", () => {
  for (const [phase, allowed] of Object.entries(ACTIONS)) {
    const actions = downloadActions(phase as DownloadPhase);
    assert.deepEqual(
      DOWNLOAD_ACTIONS.filter((action) => actions[action]),
      allowed,
      phase
    );
  }
});

test("failed, cancelled and completed downloads have Settled; every other phase has not", () => {
  const settled = (Object.keys(ACTIONS) as DownloadPhase[]).filter(isSettled);
  assert.deepEqual(settled, ["failed", "cancelled", "completed"]);
});

test("only a paused download among the Unsettled ones waits for the user", () => {
  const unsettled = (Object.keys(ACTIONS) as DownloadPhase[]).filter(
    (phase) => !isSettled(phase)
  );
  assert.deepEqual(unsettled.filter(movesOnItsOwn), [
    "queued",
    "resolving",
    "downloading",
    "packing",
    "retry-wait",
  ]);
  assert.equal(movesOnItsOwn("completed"), false);
});

test("only a real failure needs the user's attention, never a cancel or a scheduled retry", () => {
  const attention = (Object.keys(ACTIONS) as DownloadPhase[]).filter(
    downloadNeedsAttention
  );
  assert.deepEqual(attention, ["failed"]);
});
