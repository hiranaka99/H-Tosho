import type { DownloadTask } from "./api";
import { mergeDownloadPoll, newerDownload } from "./downloadPoll";
import { readField } from "../../../server/src/contracts/guards";

/** Fields that move on every byte-level SSE tick; nothing else depends on them. */
const PROGRESS_FIELDS: ReadonlySet<string> = new Set([
  "progressCurrent",
  "progressTotal",
  "speed",
  "currentFile",
  "bytesCurrent",
  "bytesTotal",
  "revision",
]);

function sameState(
  a: DownloadTask["state"] | undefined,
  b: DownloadTask["state"] | undefined
): boolean {
  if (a === b) return true;
  if (!a || !b || a.type !== b.type) return false;
  if (a.type === "retry-wait" && b.type === "retry-wait")
    return a.retryAt === b.retryAt && a.retryCount === b.retryCount;
  return true;
}

/**
 * True when `next` differs from `previous` only in progress counters, so the
 * update can be coalesced. Anything else (status, phase, state, errors, new
 * tasks) is a state change that must reach the UI immediately.
 */
export function isProgressOnlyUpdate(
  previous: DownloadTask | undefined,
  next: DownloadTask
): boolean {
  if (!previous) return false;
  for (const key of Object.keys(next)) {
    if (
      PROGRESS_FIELDS.has(key) ||
      readField(previous, key) === readField(next, key)
    )
      continue;
    if (key === "state" && sameState(previous.state, next.state)) continue;
    return false;
  }
  return true;
}

/** `cached` with the progress counters (and revision) of a progress-only `tick`. */
function withProgress(cached: DownloadTask, tick: DownloadTask): DownloadTask {
  return {
    ...cached,
    progressCurrent: tick.progressCurrent,
    progressTotal: tick.progressTotal,
    speed: tick.speed,
    currentFile: tick.currentFile,
    bytesCurrent: tick.bytesCurrent,
    bytesTotal: tick.bytesTotal,
    revision: tick.revision,
  };
}

/**
 * Fold task updates into the cached list, copy-on-write. Returns `undefined`
 * when no task actually changed (stale revisions only), so callers can skip
 * the cache write and every observer notification.
 *
 * Updates whose ids are in `progressOnly` changed only progress counters
 * since the server's previous frame, so they move just those counters: a
 * Download Phase shown ahead of the server (an optimistic control) stays until
 * a frame that really changes the phase replaces it.
 */
export function applyTaskUpdates(
  list: readonly DownloadTask[] | undefined,
  updates: Iterable<DownloadTask>,
  progressOnly: ReadonlySet<number> = new Set()
): DownloadTask[] | undefined {
  const base: readonly DownloadTask[] = Array.isArray(list) ? list : [];
  const indexById = new Map<number, number>();
  for (let i = 0; i < base.length; i++) {
    indexById.set(base[i].id, i);
  }
  /** `base`, copied on the first replaced task. */
  let copy: DownloadTask[] | null = null;
  let changed = false;
  const prepended: DownloadTask[] = [];
  const prependedIdx = new Map<number, number>();

  for (const task of updates) {
    const idx = indexById.get(task.id);
    if (idx !== undefined) {
      const existing = (copy ?? base)[idx];
      const merged = newerDownload(existing, task);
      if (merged === existing) continue;
      copy ??= [...base];
      copy[idx] = progressOnly.has(task.id)
        ? withProgress(existing, merged)
        : merged;
      changed = true;
      continue;
    }
    const pIdx = prependedIdx.get(task.id);
    if (pIdx !== undefined) {
      const merged = newerDownload(prepended[pIdx], task);
      if (merged !== prepended[pIdx]) {
        prepended[pIdx] = merged;
        changed = true;
      }
      continue;
    }
    prependedIdx.set(task.id, prepended.length);
    prepended.push(task);
    changed = true;
  }

  if (!changed) return undefined;
  const current = copy ?? [...base];
  return prepended.length ? [...prepended.toReversed(), ...current] : current;
}

function sameList(
  a: readonly DownloadTask[],
  b: readonly DownloadTask[]
): boolean {
  return a.length === b.length && a.every((task, index) => task === b[index]);
}

/** Merge a full snapshot (SSE or poll) into the cache; returns `previous` itself when nothing changed. */
export function mergeDownloadSnapshot(
  previous: DownloadTask[] | undefined,
  fresh: readonly DownloadTask[]
): DownloadTask[] {
  if (!previous) return [...fresh];
  const merged = mergeDownloadPoll(previous, fresh);
  return sameList(previous, merged) ? previous : merged;
}
