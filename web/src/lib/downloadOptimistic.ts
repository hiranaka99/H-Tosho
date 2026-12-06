import type { InfiniteData } from "@tanstack/react-query";
import type {
  DownloadHistoryPage,
  DownloadTask,
  DownloadedGallery,
} from "./api";
import {
  downloadActions,
  downloadState,
  isWorking,
  type DownloadAction,
} from "../../../server/src/contracts/downloads";
import { readField } from "../../../server/src/contracts/guards";

/** The single-download controls the Download Manager offers. */
export type TaskControl = DownloadAction | "prioritize";

export type DownloadHistoryData = InfiniteData<DownloadHistoryPage, number>;

/** Fields a progress tick moves; a rollback never touches them. */
const PROGRESS_FIELDS: ReadonlySet<string> = new Set([
  "progressCurrent",
  "progressTotal",
  "speed",
  "currentFile",
  "bytesCurrent",
  "bytesTotal",
  "revision",
]);

/** Recompute `state` from the stored fields, the way the server derives it. */
function withState(task: DownloadTask): DownloadTask {
  return { ...task, state: downloadState(task) };
}

/**
 * The task as the server will report it once `control` succeeds, so the
 * Download Manager can show it before the answer arrives. Null when the
 * control does not apply in the task's Download Phase. Prioritize needs the
 * queue's current top priority.
 */
export function afterAction(
  task: DownloadTask,
  control: TaskControl,
  topPriority = 0
): DownloadTask | null {
  const phase = task.state.type;
  if (control === "prioritize")
    return phase === "queued"
      ? { ...task, priority: Math.max(topPriority, task.priority ?? 0) + 1 }
      : null;
  if (!downloadActions(phase)[control]) return null;
  const stopped = { speed: 0, currentFile: null, phase: null };
  if (control === "pause")
    return withState({ ...task, ...stopped, status: "paused" });
  if (control === "resume")
    return withState({ ...task, ...stopped, speed: null, status: "queued" });
  if (control === "cancel")
    return withState({
      ...task,
      ...stopped,
      status: "failed",
      errorCode: "cancelled",
      errorMessage: "Cancelled by user",
      retryAt: null,
      finishedAt: new Date().toISOString(),
    });
  return withState({
    ...task,
    ...stopped,
    speed: null,
    status: "queued",
    errorCode: null,
    errorMessage: null,
    retryAt: null,
    retryCount: 0,
    startedAt: null,
    finishedAt: null,
  });
}

/** Pause all stops every queued or working download except one being packed. */
export const pausedByPauseAll = (task: DownloadTask) =>
  task.state.type === "queued" ||
  (isWorking(task.state.type) && task.state.type !== "packing");

/**
 * Undo an optimistic control that the server rejected. Only the fields the
 * control changed go back, and only while they still show what it set: a
 * frame from the server since then is the truth and stays, as do progress
 * counters that ticked in meanwhile.
 */
export function rollBackTask(
  current: DownloadTask,
  optimistic: DownloadTask,
  base: DownloadTask
): DownloadTask {
  const changed = Object.keys(optimistic).filter(
    (key) =>
      !PROGRESS_FIELDS.has(key) &&
      JSON.stringify(readField(optimistic, key)) !==
        JSON.stringify(readField(base, key))
  );
  const untouched = changed.every(
    (key) =>
      JSON.stringify(readField(current, key)) ===
      JSON.stringify(readField(optimistic, key))
  );
  if (!untouched || changed.length === 0) return current;
  return Object.assign(
    {},
    current,
    Object.fromEntries(changed.map((key) => [key, readField(base, key)]))
  );
}

/**
 * Completed history pages without the removed downloads. `liveRemoved`
 * counts removed completed downloads from the live list, which the server
 * orders before every page: each page's offset moves back by the entries
 * removed ahead of it, so the next page starts where the server's will.
 * Returns `data` itself when nothing loaded changed.
 */
export function withoutHistory(
  data: DownloadHistoryData | undefined,
  ids: ReadonlySet<number>,
  liveRemoved: number
): DownloadHistoryData | undefined {
  if (!data) return data;
  let removedBefore = liveRemoved;
  const pageParams: number[] = [];
  const kept = data.pages.map((page, index) => {
    pageParams.push((data.pageParams[index] ?? 0) - removedBefore);
    const items = page.items.filter((task) => !ids.has(task.id));
    removedBefore += page.items.length - items.length;
    return items.length === page.items.length ? page : { ...page, items };
  });
  if (removedBefore === 0) return data;
  return {
    pages: kept.map((page) => ({
      ...page,
      total: Math.max(0, page.total - removedBefore),
    })),
    pageParams,
  };
}

/** Every history page emptied, as Clear completed leaves it. */
export function clearedHistory(
  data: DownloadHistoryData | undefined
): DownloadHistoryData | undefined {
  if (!data) return data;
  return {
    pages: data.pages.map(() => ({ items: [], total: 0 })),
    pageParams: data.pageParams.map(() => 0),
  };
}

/**
 * The completed-gallery index without one entry for each removed completed
 * download. Returns `list` itself when none of them was completed.
 */
export function withoutCompletedGalleries(
  list: DownloadedGallery[] | undefined,
  removed: readonly DownloadTask[]
): DownloadedGallery[] | undefined {
  if (!list) return list;
  let next: DownloadedGallery[] | null = null;
  for (const task of removed) {
    if (task.state.type !== "completed") continue;
    const current: DownloadedGallery[] = next ?? list;
    const index = current.findIndex(
      (entry) =>
        entry.source === task.source &&
        entry.galleryId === task.galleryId &&
        entry.finishedAt === task.finishedAt
    );
    if (index < 0) continue;
    next = current.toSpliced(index, 1);
  }
  return next ?? list;
}

/**
 * Downloads with a control in flight. Claiming is synchronous, so a second
 * click in the same frame is refused before any request starts.
 */
export interface PendingDownloads {
  /** Claim the ids that are free; returns the claimed ones. */
  claim: (ids: readonly number[]) => number[];
  release: (ids: readonly number[]) => void;
  isPending: (id: number) => boolean;
  subscribe: (listener: () => void) => () => void;
}

export function createPendingDownloads(): PendingDownloads {
  const pending = new Set<number>();
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach((listener) => listener());
  return {
    claim: (ids) => {
      const claimed = ids.filter((id) => !pending.has(id));
      for (const id of claimed) pending.add(id);
      if (claimed.length) notify();
      return claimed;
    },
    release: (ids) => {
      let changed = false;
      for (const id of ids) changed = pending.delete(id) || changed;
      if (changed) notify();
    },
    isPending: (id) => pending.has(id),
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
