import type { QueryClient, QueryKey } from "@tanstack/react-query";
import type { DownloadTask, DownloadedGallery } from "./api/downloads";
import {
  afterAction,
  clearedHistory,
  pausedByPauseAll,
  rollBackDownload,
  withoutCompletedGalleries,
  withoutHistory,
  type DownloadHistoryData,
  type DownloadControl,
} from "./downloadControlResults";
import { queryKeys } from "./queryKeys";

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

export type BulkControl =
  | "pauseAll"
  | "resumeAll"
  | "retryFailed"
  | "clearCompleted"
  | "clearCancelled";

/** One download a control changes on screen; `next: null` takes it off. */
interface Change {
  base: DownloadTask;
  next: DownloadTask | null;
  /** Whether it was in the live list (rather than an older history page). */
  live: boolean;
}

/** What a control shows before the server answers. */
interface Plan {
  tasks: Change[];
  /** Downloads it takes out of the list or history. */
  removals?: number[];
  history?: (
    data: DownloadHistoryData | undefined
  ) => DownloadHistoryData | undefined;
  completed?: (
    list: DownloadedGallery[] | undefined
  ) => DownloadedGallery[] | undefined;
}

type Swap = { before: unknown; after: unknown };

/** What a control changed on screen, so a refusal can undo it. */
export interface Optimistic {
  tasks: Change[];
  removals: number[];
  history?: Swap;
  completed?: Swap;
}

/** The downloads each bulk control acts on, as the server picks them. */
const BULK_TARGETS: Record<BulkControl, (task: DownloadTask) => boolean> = {
  pauseAll: pausedByPauseAll,
  resumeAll: (task) => task.state.type === "paused",
  retryFailed: (task) => task.state.type === "failed",
  clearCompleted: (task) => task.state.type === "completed",
  clearCancelled: (task) => task.state.type === "cancelled",
};
const BULK_CHANGE: Partial<Record<BulkControl, DownloadControl>> = {
  pauseAll: "pause",
  resumeAll: "resume",
  retryFailed: "retry",
};

const DOWNLOADS: QueryKey = ["downloads"];

/** Insert into a list ordered newest id first, as the server sends it. */
function insertById(list: DownloadTask[], task: DownloadTask): DownloadTask[] {
  const index = list.findIndex((other) => other.id < task.id);
  return index < 0 ? [...list, task] : list.toSpliced(index, 0, task);
}

export interface OptimisticDownloads {
  /** Downloads with a control in flight. */
  pending: PendingDownloads;
  /** Claim one download for a control; false while another is in flight. */
  claim: (id: number) => boolean;
  /** Claim what a bulk control acts on; null when there is nothing to send. */
  claimBulk: (bulk: BulkControl) => number[] | null;
  /** Show a single-download control's result now. */
  showControl: (id: number, control: DownloadControl) => Optimistic;
  /** Take one download out of the list and history now. */
  showRemove: (id: number) => Optimistic;
  /** Show a bulk control's result for the downloads it claimed. */
  showBulk: (bulk: BulkControl, ids: readonly number[]) => Optimistic;
  /** Undo what a refused control showed, keeping what the server sent since. */
  rollBack: (shown: Optimistic | undefined) => void;
  /**
   * A bulk control was answered: undo what it showed for the downloads the
   * server left alone, since no frame will ever correct those. Without
   * `changed` (an older server) every shown download is kept.
   */
  keepChanged: (
    shown: Optimistic | undefined,
    changed: readonly number[] | null | undefined
  ) => void;
  /** The server accepted; without the stream no frame will confirm removals. */
  accepted: (shown: Optimistic | undefined, streamLive: boolean) => void;
  /**
   * The control settled: its downloads take controls again. True when Settle
   * tracking was shown an older view of any of them, so it must look again.
   */
  finish: (ids: readonly number[]) => boolean;
  /** Tasks as the server last reported them, for Settle tracking. */
  serverView: (tasks: DownloadTask[]) => DownloadTask[];
  /** Apply a stream `removed` frame to history and the completed galleries. */
  handleRemoved: (ids: readonly number[], dropped: DownloadTask[]) => void;
}

/**
 * Optimistic Download Manager controls over the query cache. A control claims
 * its downloads (one in flight takes no other until it settles), writes its
 * result into the cached list, history pages and completed galleries, and
 * returns a record that undoes exactly that when the server refuses. The
 * stream stays the truth: its next frame for a download replaces what the
 * control showed. `onListChange` hears every write to the list.
 */
export function createOptimisticDownloads(
  qc: QueryClient,
  onListChange: (tasks: DownloadTask[]) => void
): OptimisticDownloads {
  const pending = createPendingDownloads();
  /** Each download as the server last had it, while a control is in flight. */
  const bases = new Map<number, DownloadTask>();
  /** Downloads a control already took out, whose `removed` frame changes nothing. */
  const expectedRemovals = new Set<number>();

  const readTasks = () => qc.getQueryData<DownloadTask[]>(DOWNLOADS) ?? [];
  const historyItems = () =>
    (
      qc.getQueryData<DownloadHistoryData>(queryKeys.downloadsHistory())
        ?.pages ?? []
    ).flatMap((page) => page.items);
  const find = (id: number) => {
    const inLive = readTasks().find((task) => task.id === id);
    return {
      base: inLive ?? historyItems().find((task) => task.id === id),
      live: !!inLive,
    };
  };

  const swap = <T>(
    key: QueryKey,
    update: ((value: T | undefined) => T | undefined) | undefined
  ): Swap | undefined => {
    if (!update) return undefined;
    const before = qc.getQueryData<T>(key);
    const after = update(before);
    if (after === before) return undefined;
    qc.setQueryData(key, after);
    return { before, after };
  };

  const show = (plan: Plan): Optimistic => {
    // A poll already on its way predates the control: drop its answer.
    void qc.cancelQueries({ queryKey: DOWNLOADS });
    const removals = plan.removals ?? [];
    for (const id of removals) expectedRemovals.add(id);
    const changes = new Map(plan.tasks.map((c) => [c.base.id, c]));
    if (changes.size) {
      qc.setQueryData<DownloadTask[]>(DOWNLOADS, (prev) => {
        if (!prev) return prev;
        const seen = new Set<number>();
        let next = prev.flatMap((task) => {
          const change = changes.get(task.id);
          if (!change) return [task];
          seen.add(task.id);
          return change.next ? [change.next] : [];
        });
        // Download again on an older history entry moves it into the queue.
        for (const change of changes.values())
          if (change.next && !seen.has(change.base.id))
            next = insertById(next, change.next);
        return next;
      });
      for (const { base, next } of plan.tasks)
        if (next) bases.set(base.id, base);
      onListChange(readTasks());
    }
    return {
      tasks: plan.tasks,
      removals,
      history: swap(queryKeys.downloadsHistory(), plan.history),
      completed: swap(queryKeys.downloadsCompleted(), plan.completed),
    };
  };

  const rollBack = (shown: Optimistic | undefined) => {
    if (!shown) return;
    for (const id of shown.removals) expectedRemovals.delete(id);
    if (shown.tasks.length) {
      qc.setQueryData<DownloadTask[]>(DOWNLOADS, (prev) => {
        if (!prev) return prev;
        let next = prev;
        for (const { base, next: optimistic, live } of shown.tasks) {
          const index = next.findIndex((task) => task.id === base.id);
          if (!optimistic) {
            if (live && index < 0) next = insertById(next, base);
            continue;
          }
          if (index < 0) continue;
          const restored = rollBackDownload(next[index], optimistic, base);
          if (restored === next[index]) continue;
          next = live ? next.with(index, restored) : next.toSpliced(index, 1);
        }
        return next;
      });
      onListChange(readTasks());
    }
    for (const [key, change] of [
      [queryKeys.downloadsHistory(), shown.history],
      [queryKeys.downloadsCompleted(), shown.completed],
    ] as const) {
      if (!change) continue;
      // Restore only what nothing has replaced since; otherwise ask again.
      if (qc.getQueryData(key) === change.after)
        qc.setQueryData(key, change.before);
      else void qc.invalidateQueries({ queryKey: key });
    }
  };

  return {
    pending,
    claim: (id) => pending.claim([id]).length > 0,
    claimBulk: (bulk) => {
      const ids = pending.claim(
        readTasks()
          .filter(BULK_TARGETS[bulk])
          .map((task) => task.id)
      );
      // Clear completed also reaches history this tab never loaded.
      return ids.length || bulk === "clearCompleted" ? ids : null;
    },

    showControl: (id, control) => {
      const { base, live } = find(id);
      const topPriority = Math.max(
        0,
        ...readTasks()
          .filter((task) => task.state.type === "queued")
          .map((task) => task.priority ?? 0)
      );
      const next = base && afterAction(base, control, topPriority);
      if (!base || !next) return show({ tasks: [] });
      // Download again takes a completed download out of the history.
      const leaves = base.state.type === "completed";
      return show({
        tasks: [{ base, next, live }],
        history: leaves
          ? (data) => withoutHistory(data, new Set([id]), live ? 1 : 0)
          : undefined,
        completed: leaves
          ? (list) => withoutCompletedGalleries(list, [base])
          : undefined,
      });
    },

    showRemove: (id) => {
      const { base, live } = find(id);
      if (!base) return show({ tasks: [], removals: [id] });
      return show({
        tasks: [{ base, next: null, live }],
        removals: [id],
        history: (data) =>
          withoutHistory(
            data,
            new Set([id]),
            live && base.state.type === "completed" ? 1 : 0
          ),
        completed: (list) => withoutCompletedGalleries(list, [base]),
      });
    },

    showBulk: (bulk, ids) => {
      const claimed = new Set(ids);
      const targets = readTasks().filter((task) => claimed.has(task.id));
      const control = BULK_CHANGE[bulk];
      if (control)
        return show({
          tasks: targets.flatMap((base) => {
            const next = afterAction(base, control);
            return next ? [{ base, next, live: true }] : [];
          }),
        });
      const tasks = targets.map((base) => ({ base, next: null, live: true }));
      if (bulk === "clearCancelled") return show({ tasks, removals: [...ids] });
      return show({
        tasks,
        removals: [...ids, ...historyItems().map((task) => task.id)],
        history: clearedHistory,
        completed: (list) => (list?.length ? [] : list),
      });
    },

    rollBack,

    keepChanged: (shown, changed) => {
      if (!shown || !changed) return;
      const kept = new Set(changed);
      const skipped = shown.tasks.filter(({ base }) => !kept.has(base.id));
      if (skipped.length) rollBack({ tasks: skipped, removals: [] });
    },

    accepted: (shown, streamLive) => {
      if (!streamLive && shown)
        for (const id of shown.removals) expectedRemovals.delete(id);
    },

    finish: (ids) => {
      let hidden = false;
      for (const id of ids) hidden = bases.delete(id) || hidden;
      pending.release(ids);
      return hidden;
    },

    serverView: (tasks) =>
      bases.size ? tasks.map((task) => bases.get(task.id) ?? task) : tasks,

    // A removal this tab did not make: take what it knows out of history, and
    // refetch only what it cannot know (older history it never loaded).
    handleRemoved: (ids, dropped) => {
      const unexpected = new Set(
        ids.filter((id) => !expectedRemovals.delete(id))
      );
      if (unexpected.size === 0) return;
      const historyKey = queryKeys.downloadsHistory();
      const completedKey = queryKeys.downloadsCompleted();
      const live = dropped.filter((task) => unexpected.has(task.id));
      const known = [
        ...live,
        ...historyItems().filter((task) => unexpected.has(task.id)),
      ];
      const history = qc.getQueryData<DownloadHistoryData>(historyKey);
      const nextHistory = withoutHistory(
        history,
        unexpected,
        live.filter((task) => task.state.type === "completed").length
      );
      if (nextHistory !== history) qc.setQueryData(historyKey, nextHistory);
      const knownIds = new Set(known.map((task) => task.id));
      const completed = qc.getQueryData<DownloadedGallery[]>(completedKey);
      if ([...unexpected].some((id) => !knownIds.has(id))) {
        // Nothing left to take out of an empty history.
        if (completed?.length)
          void qc.invalidateQueries({ queryKey: completedKey });
        if (nextHistory?.pages.some((page) => page.total > 0))
          void qc.invalidateQueries({ queryKey: historyKey });
        return;
      }
      const nextCompleted = withoutCompletedGalleries(completed, known);
      if (nextCompleted !== completed)
        qc.setQueryData(completedKey, nextCompleted);
    },
  };
}
