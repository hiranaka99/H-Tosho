import type { DownloadTask } from "./api/downloads";
import {
  isSettled,
  type DownloadPhase,
  type SettledPhase,
} from "../../../server/src/contracts/downloads";

/** The Download Phase of a gallery's Unsettled download. */
export type GalleryDownloadPhase = Exclude<DownloadPhase, SettledPhase>;

export interface GalleryPhaseStore {
  subscribe: (key: string, listener: () => void) => () => void;
  get: (key: string) => GalleryDownloadPhase | undefined;
  /** The server accepted download `id` for gallery `key` before it was listed. */
  markQueued: (key: string, id: number) => void;
  sync: (tasks: DownloadTask[]) => void;
}

/**
 * How long an accepted download shows Queued while no list reports it. The
 * stream or a poll lists a new download within seconds, so one never listed
 * by then is gone.
 */
export const ACCEPTED_ENQUEUE_TTL_MS = 30_000;

/**
 * Each gallery's Download Phase, keyed `source:galleryId`, so a gallery card
 * re-renders only when its own phase changes. A download the server accepted
 * shows Queued from the answer on, before any list reports it, so the
 * Download button never flickers back.
 */
export function createGalleryPhaseStore(): GalleryPhaseStore {
  let phases = new Map<string, GalleryDownloadPhase>();
  let lastTasks: DownloadTask[] = [];
  /** Accepted downloads no list has reported yet, by gallery key. */
  const acceptedEnqueues = new Map<
    string,
    { id: number; timer: ReturnType<typeof setTimeout> }
  >();
  const listeners = new Map<string, Set<() => void>>();

  const clearAccepted = (key: string) => {
    const pending = acceptedEnqueues.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    acceptedEnqueues.delete(key);
  };

  const sync = (tasks: DownloadTask[]) => {
    lastTasks = tasks;
    const next = new Map<string, GalleryDownloadPhase>();
    let newestId = 0;
    for (const task of tasks) {
      newestId = Math.max(newestId, task.id);
      const key = `${task.source}:${task.galleryId}`;
      if (acceptedEnqueues.get(key)?.id === task.id) clearAccepted(key);
      if (next.has(key)) continue;
      const phase = task.state.type;
      if (!isSettled(phase)) next.set(key, phase);
    }
    for (const [key, { id }] of acceptedEnqueues) {
      // Downloads are listed in the order they were created: a list holding a
      // newer one would hold this one too, had it not been removed already.
      if (newestId > id) clearAccepted(key);
      else if (!next.has(key)) next.set(key, "queued");
    }
    const changed = new Set<string>();
    for (const [key, val] of next)
      if (phases.get(key) !== val) changed.add(key);
    for (const key of phases.keys()) if (!next.has(key)) changed.add(key);
    phases = next;
    for (const key of changed)
      listeners.get(key)?.forEach((listener) => listener());
  };

  return {
    subscribe: (key, listener) => {
      let set = listeners.get(key);
      if (!set) {
        set = new Set();
        listeners.set(key, set);
      }
      const entrySet = set;
      entrySet.add(listener);
      return () => {
        entrySet.delete(listener);
        if (entrySet.size === 0) listeners.delete(key);
      };
    },
    get: (key) => phases.get(key),
    markQueued: (key, id) => {
      if (phases.has(key)) return;
      clearAccepted(key);
      const timer = setTimeout(() => {
        if (acceptedEnqueues.get(key)?.id !== id) return;
        acceptedEnqueues.delete(key);
        sync(lastTasks);
      }, ACCEPTED_ENQUEUE_TTL_MS);
      acceptedEnqueues.set(key, { id, timer });
      phases.set(key, "queued");
      listeners.get(key)?.forEach((listener) => listener());
    },
    sync,
  };
}
