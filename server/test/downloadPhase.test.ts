import assert from "node:assert/strict";
import { test } from "node:test";
import {
  DOWNLOAD_ACTIONS,
  downloadActions,
  DOWNLOAD_PHASES,
  DOWNLOAD_STATUSES,
  downloadNeedsAttention,
  downloadState,
  isSettled,
  isWorking,
  movesOnItsOwn,
  settleOutcome,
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

test("each example stored download has the Download Phase the glossary gives it", () => {
  for (const [name, task, phase] of PHASES)
    assert.equal(downloadState(task).type, phase, name);
});

test("a scheduled retry keeps its deadline and attempt count", () => {
  assert.deepEqual(
    downloadState(stored("failed", { errorCode: "network", retryAt: "later" })),
    { type: "retry-wait", retryAt: "later", retryCount: 1 }
  );
});

interface PhaseRules {
  actions: DownloadAction[];
  settled: boolean;
  movesOnItsOwn: boolean;
  working: boolean;
  needsAttention: boolean;
  outcome: string | null;
}

/** Everything each phase means, written out from the glossary and the agreed action rule. */
const RULES: Record<DownloadPhase, PhaseRules> = {
  queued: {
    actions: ["pause", "cancel"],
    settled: false,
    movesOnItsOwn: true,
    working: false,
    needsAttention: false,
    outcome: null,
  },
  resolving: {
    actions: ["pause", "cancel"],
    settled: false,
    movesOnItsOwn: true,
    working: true,
    needsAttention: false,
    outcome: null,
  },
  downloading: {
    actions: ["pause", "cancel"],
    settled: false,
    movesOnItsOwn: true,
    working: true,
    needsAttention: false,
    outcome: null,
  },
  packing: {
    actions: [],
    settled: false,
    movesOnItsOwn: true,
    working: true,
    needsAttention: false,
    outcome: null,
  },
  paused: {
    actions: ["resume", "cancel"],
    settled: false,
    movesOnItsOwn: false,
    working: false,
    needsAttention: false,
    outcome: null,
  },
  "retry-wait": {
    actions: ["cancel", "retry"],
    settled: false,
    movesOnItsOwn: true,
    working: false,
    needsAttention: false,
    outcome: null,
  },
  failed: {
    actions: ["retry"],
    settled: true,
    movesOnItsOwn: false,
    working: false,
    needsAttention: true,
    outcome: "failed",
  },
  cancelled: {
    actions: ["retry"],
    settled: true,
    movesOnItsOwn: false,
    working: false,
    needsAttention: false,
    outcome: "cancelled",
  },
  completed: {
    actions: ["retry"],
    settled: true,
    movesOnItsOwn: false,
    working: false,
    needsAttention: false,
    outcome: "completed",
  },
};

function rulesOf(phase: DownloadPhase): PhaseRules {
  const actions = downloadActions(phase);
  return {
    actions: DOWNLOAD_ACTIONS.filter((action) => actions[action]),
    settled: isSettled(phase),
    movesOnItsOwn: movesOnItsOwn(phase),
    working: isWorking(phase),
    needsAttention: downloadNeedsAttention(phase),
    outcome: settleOutcome(phase),
  };
}

test("each phase allows exactly the actions the server accepts and Settles as the glossary says", () => {
  for (const phase of DOWNLOAD_PHASES)
    assert.deepEqual(rulesOf(phase), RULES[phase], phase);
});

/** The phases a stored status can lead to; the other fields only choose among them. */
const PHASES_OF_STATUS: Record<DownloadStatus, DownloadPhase[]> = {
  queued: ["queued"],
  paused: ["paused"],
  completed: ["completed"],
  downloading: ["resolving", "downloading", "packing"],
  failed: ["failed", "cancelled", "retry-wait"],
};

test("every stored combination has one Download Phase, and its rules follow from that phase alone", () => {
  let combinations = 0;
  for (const status of DOWNLOAD_STATUSES)
    for (const errorCode of [null, "network", "cancelled"] as const)
      for (const retryAt of [null, LATER])
        for (const phase of [
          null,
          "resolving",
          "downloading",
          "packing",
        ] as const)
          for (const progressTotal of [0, 24]) {
            combinations++;
            const fields = { status, errorCode, retryAt, phase, progressTotal };
            const name = JSON.stringify(fields);
            const derived = downloadState(stored(status, fields)).type;
            assert.ok(PHASES_OF_STATUS[status].includes(derived), name);
            // A cancel the user chose always wins over a leftover deadline.
            if (status === "failed" && errorCode === "cancelled")
              assert.equal(derived, "cancelled", name);
            // Packing is only ever what the engine says it is doing.
            if (status === "downloading")
              assert.equal(derived === "packing", phase === "packing", name);
            assert.deepEqual(rulesOf(derived), RULES[derived], name);
          }
  assert.equal(combinations, 5 * 3 * 2 * 4 * 2);
});
