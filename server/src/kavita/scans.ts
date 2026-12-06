import { sleep } from "../lib/http.js";

export type ScanOutcome = "completed" | "timed-out" | "status-unavailable";

/**
 * How long after a wait begins an idle Kavita task status may be trusted
 * (with a caller's `verify`) rather than read as a task not yet visible.
 */
export const DEFAULT_SCAN_SETTLE_MS = 1_000;
interface ScanClient {
  isTaskRunning(): Promise<boolean>;
}

/** Poll intervals inside the grace window: fast scans are noticed within seconds, slow ones settle at `pollMs`. */
const GRACE_RAMP_MS = [500, 1_000, 2_000, 3_000];

/** The `poll`th interval inside the grace window, or after it once Kavita may have deferred the scan. */
function pollInterval(basePollMs: number, poll: number, afterGrace: boolean) {
  if (!afterGrace)
    return Math.min(basePollMs, GRACE_RAMP_MS[poll] ?? basePollMs);
  if (basePollMs < 1000) return basePollMs;
  return Math.min(
    Math.max(basePollMs, 15_000),
    Math.round(basePollMs * Math.pow(1.5, poll))
  );
}

/**
 * A newly queued scan may remain invisible briefly; do not accept immediate
 * idle. `verify` lets a caller end the wait early: once Kavita reports idle and
 * `settleMs` has passed since the wait began, a true answer (Kavita already
 * shows the expected change) counts as completed. A false or failed check keeps
 * waiting for the grace window as before.
 */
export async function waitForScan(
  client: ScanClient,
  options: {
    deadline: number;
    pollMs?: number;
    graceMs?: number;
    settleMs?: number;
    verify?: () => Promise<boolean>;
    checkCancelled?: () => void;
    signal?: AbortSignal;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  }
): Promise<ScanOutcome> {
  const now = options.now ?? Date.now;
  const wait = options.sleep ?? sleep;
  const startedAt = now();
  const graceUntil = startedAt + (options.graceMs ?? 15_000);
  const settledAt = startedAt + (options.settleMs ?? DEFAULT_SCAN_SETTLE_MS);
  const basePollMs = options.pollMs ?? 5_000;
  let observed = false;
  let pollsAfterGrace = 0;
  let pollsInGrace = 0;
  for (;;) {
    options.checkCancelled?.();
    if (now() >= options.deadline) return "timed-out";
    let running: boolean;
    try {
      running = await client.isTaskRunning();
    } catch {
      options.checkCancelled?.();
      return "status-unavailable";
    }
    options.checkCancelled?.();
    if (running) observed = true;
    else if (observed || now() >= graceUntil) return "completed";
    else if (options.verify && now() >= settledAt) {
      const verified = await options.verify().catch(() => false);
      options.checkCancelled?.();
      if (verified) return "completed";
    }
    const afterGrace = now() >= graceUntil;
    const nextPollMs = pollInterval(
      basePollMs,
      afterGrace ? pollsAfterGrace++ : pollsInGrace++,
      afterGrace
    );
    await wait(
      Math.min(nextPollMs, Math.max(0, options.deadline - now())),
      options.signal
    );
  }
}
