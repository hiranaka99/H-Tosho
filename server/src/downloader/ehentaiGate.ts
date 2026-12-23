/**
 * Bounded, abort-aware request gate for the E-Hentai family hosts.
 *
 * E-Hentai documents at most one search request per ~3 seconds and enforces
 * image-view quotas (HTTP 509 when exhausted). This gate makes those limits
 * structural for every workflow that touches the family hosts (settings
 * access tests, search, metadata, page resolution, previews, downloads):
 *
 * - requests on a lane start at least `minGapMs` apart, even when many
 *   callers race;
 * - someone reading a preview is waiting for each page, so preview requests
 *   may spend a small burst (`previewBurst` starts, close together) before
 *   that gap applies. The burst is earned back only by leaving the lane
 *   unused, so a lane never starts more than `previewBurst` requests above
 *   its paced rate, however previews and other work mix;
 * - at most `maxConcurrent` requests are in flight per lane;
 * - `setCooldown` pushes out every future start (Retry-After, quota, bans);
 * - an AbortSignal rejects the wait and releases nothing — queued work is
 *   cancelled, never parked forever, and pacing slots already reserved are
 *  not "reused" (conservative: a cancelled request still costs pacing).
 *
 * User settings may lower load (fewer concurrent images, larger delay) but
 * may not bypass a lane's floor: callers combine their own limits with the
 * gate's, taking the stricter of the two.
 */

export class RequestAbortedError extends Error {
  constructor() {
    // Deliberately not matched by the transient-error patterns in
    // requests.ts: an abort is an intentional stop, not a network blip.
    super("Request cancelled");
    this.name = "AbortError";
  }
}

export interface GateLane {
  /** Minimum pacing gap between consecutive starts on this lane (ms). */
  readonly minGapMs: number;
  /**
   * Wait for permission to start one request on this lane. Resolves with a
   * release function that MUST be called exactly once when the request
   * completes (success, failure, or abort after the start).
   */
  acquire(
    signal?: AbortSignal,
    options?: {
      /** A page someone is looking at: may use the lane's preview burst. */
      preview?: boolean;
    }
  ): Promise<() => void>;
  /** Defer every future start until `untilMs` (epoch ms). */
  setCooldown(untilMs: number): void;
  /** Milliseconds remaining on the current cooldown (0 when none). */
  cooldownRemainingMs(): number;
  /** Approximate queue/pacing wait (ms) before a new request on this lane could start. */
  estimatedWaitMs(): number;
}

/** Spacing inside a preview burst, so its requests never land all at once. */
const PREVIEW_BURST_GAP_MS = 250;
const MAX_TIMER_MS = 2 ** 31 - 1;

interface Waiter {
  preview: boolean;
  /** Preview requests that started ahead of this older one. */
  overtaken: number;
  start: () => void;
}

function createLane({
  minGapMs,
  maxConcurrent,
  previewBurst = 1,
}: LaneConfig): GateLane {
  const queue: Waiter[] = [];
  let active = 0;
  let lastStartAt = 0;
  let cooldownUntil = 0;
  /** When the starts so far are paid off at one per `minGapMs`. */
  let paidUntil = 0;
  let timer: NodeJS.Timeout | undefined;
  /** How far ahead of its paced rate the lane may run for previews. */
  const burstCreditMs = (previewBurst - 1) * minGapMs;

  function dueAt(waiter: Waiter): number {
    const paced = lastStartAt + minGapMs;
    const due = waiter.preview
      ? Math.min(
          paced,
          Math.max(
            lastStartAt + PREVIEW_BURST_GAP_MS,
            paidUntil - burstCreditMs
          )
        )
      : paced;
    return Math.max(due, cooldownUntil);
  }

  /** Oldest first. A preview request that is due sooner goes ahead of older
   *  ordinary work, but only `previewBurst` times per waiting request. */
  function nextWaiter(): Waiter | undefined {
    const oldest = queue[0];
    if (!oldest) return undefined;
    for (const waiter of queue) {
      if (waiter.preview)
        return dueAt(waiter) < dueAt(oldest) ? waiter : oldest;
      if (waiter.overtaken >= previewBurst) break;
    }
    return oldest;
  }

  function pump(): void {
    clearTimeout(timer);
    while (active < maxConcurrent) {
      const next = nextWaiter();
      if (!next) return;
      const now = Date.now();
      const wait = dueAt(next) - now;
      if (wait > 0) {
        // Timers can fire a millisecond early by `Date.now()`, and a cooldown
        // can move the due time: every wake-up works it out again.
        timer = setTimeout(pump, Math.min(wait, MAX_TIMER_MS));
        return;
      }
      const position = queue.indexOf(next);
      for (const older of queue.slice(0, position)) older.overtaken++;
      queue.splice(position, 1);
      active++;
      lastStartAt = now;
      paidUntil = Math.max(paidUntil, now) + minGapMs;
      next.start();
    }
  }

  function release(): void {
    active--;
    pump();
  }

  return {
    minGapMs,
    acquire(signal, options): Promise<() => void> {
      if (signal?.aborted) return Promise.reject(new RequestAbortedError());
      return new Promise<() => void>((resolve, reject) => {
        const onAbort = (): void => {
          queue.splice(queue.indexOf(waiter), 1);
          reject(new RequestAbortedError());
          pump();
        };
        const waiter: Waiter = {
          preview: options?.preview === true,
          overtaken: 0,
          start: () => {
            signal?.removeEventListener("abort", onAbort);
            resolve(release);
          },
        };
        signal?.addEventListener("abort", onAbort, { once: true });
        queue.push(waiter);
        pump();
      });
    },
    setCooldown(untilMs: number): void {
      if (!Number.isFinite(untilMs) || untilMs <= cooldownUntil) return;
      cooldownUntil = untilMs;
      // The provider asked for less traffic: no burst straight after.
      paidUntil = Math.max(paidUntil, untilMs + burstCreditMs);
    },
    cooldownRemainingMs(): number {
      return Math.max(0, cooldownUntil - Date.now());
    },
    estimatedWaitMs(): number {
      const now = Date.now();
      const nextWindow = Math.max(now, lastStartAt + minGapMs, cooldownUntil);
      const backlog = (active >= maxConcurrent ? 1 : 0) + queue.length;
      return Math.max(0, nextWindow - now) + backlog * minGapMs;
    },
  };
}

export interface EhentaiGate {
  /** Search/gallery HTML and page-resolution requests on the family hosts. */
  html: GateLane;
  /** api.e-hentai.org metadata requests (batched gdata). */
  api: GateLane;
  /** Viewer image byte transfers across all active family downloads. */
  image: GateLane;
}

/** Defaults per the documented limits: >=3s between HTML/API request starts,
 *  one concurrent HTML resolution, and image starts at least 3s apart with at
 *  most two in flight (a sustainable rate under the default 250-images/10min
 *  quota even when several galleries download concurrently). A preview burst
 *  covers the page on screen and the three the reader loads around it. */
export const EHENTAI_GATE_DEFAULTS = {
  html: { minGapMs: 3000, maxConcurrent: 1, previewBurst: 4 },
  api: { minGapMs: 3000, maxConcurrent: 1 },
  image: { minGapMs: 3000, maxConcurrent: 2, previewBurst: 4 },
} as const;

export interface LaneConfig {
  minGapMs: number;
  maxConcurrent: number;
  /** Starts a preview may make close together on an unused lane (default 1:
   *  no burst). */
  previewBurst?: number;
}

let gate: EhentaiGate | null = null;
let laneOverride: {
  html?: LaneConfig;
  api?: LaneConfig;
  image?: LaneConfig;
} | null = null;

/** The shared gate across every E-Hentai-family workflow in this process. */
export function getEhentaiGate(): EhentaiGate {
  if (!gate) {
    const html = laneOverride?.html ?? EHENTAI_GATE_DEFAULTS.html;
    const api = laneOverride?.api ?? EHENTAI_GATE_DEFAULTS.api;
    const image = laneOverride?.image ?? EHENTAI_GATE_DEFAULTS.image;
    gate = {
      html: createLane(html),
      api: createLane(api),
      image: createLane(image),
    };
  }
  return gate;
}

/** Replace the shared gate (tests). Drops all pacing/cooldown state.
 *  `override` temporarily narrows per-lane pacing for fast tests; omitted
 *  lanes keep the production defaults. */
export function resetEhentaiGate(override?: {
  html?: LaneConfig;
  api?: LaneConfig;
  image?: LaneConfig;
}): void {
  gate = null;
  laneOverride = override ?? null;
}
