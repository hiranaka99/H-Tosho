import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { DownloadTask } from "./api/downloads";
import { isDownloadEvent } from "./apiResponses";
import { parseJson } from "../../../server/src/contracts/guards";
import {
  applyTaskUpdates,
  isProgressOnlyUpdate,
  mergeDownloadSnapshot,
} from "./downloadEventBuffer";
import { newerDownload } from "./downloadPoll";

/** Progress-only ticks (the server sends one per task at most every 200ms) are
 * folded into the cache at most this often. */
const PROGRESS_FLUSH_MS = 200;
/** Give the stream this long to deliver its snapshot before polling instead. */
const CONNECT_TIMEOUT_MS = 1_350;
/** A stream the browser gave up on is opened again this often, like the poll standing in for it. */
export const STREAM_REOPEN_MS = 5_000;

/**
 * `connecting`: waiting for the stream's first snapshot (no REST fetch yet).
 * `live`: the stream delivered a snapshot and is folding updates into the cache.
 * `offline`: the stream is down or unsupported — callers poll instead.
 */
export type DownloadStreamState = "connecting" | "live" | "offline";

/**
 * Subscribe to the download Server-Sent Events stream and fold updates straight
 * into the react-query `['downloads']` cache so the UI is live without polling.
 *
 * - `snapshot`: replaces the whole list (sent first on every connect).
 * - `task`: upserts a single task by id. Progress-only ticks are buffered and
 *   flushed every PROGRESS_FLUSH_MS (held entirely while the tab is hidden);
 *   any other change flushes the buffer immediately along with itself and
 *   triggers `onStateChange`.
 * - `removed`: drops tasks by id, triggers `onStateChange` and hands the ids
 *   and the dropped tasks to `onRemoved`, which updates history.
 *
 * Progress-only ticks move just the progress counters of the cached task, so
 * a Download Phase shown ahead of the server (an optimistic control) waits for
 * the frame that really changes it.
 *
 * EventSource reconnects automatically after a dropped connection; while it is
 * down the state is `offline` so callers can fall back to polling. It gives up
 * for good on an HTTP error (a proxy answering for a server that is
 * restarting), so a stream closed that way is opened again.
 */
export function useDownloadEvents(
  onStateChange: (tasks: DownloadTask[]) => void,
  onRemoved: (ids: readonly number[], removed: DownloadTask[]) => void
): DownloadStreamState {
  const qc = useQueryClient();
  // Without EventSource, rely on the polling fallback from the start.
  const [state, setState] = React.useState<DownloadStreamState>(() =>
    typeof EventSource === "undefined" ? "offline" : "connecting"
  );
  const notifyStateChange = React.useEffectEvent((tasks: DownloadTask[]) =>
    onStateChange(tasks)
  );
  const notifyRemoved = React.useEffectEvent(
    (ids: readonly number[], removed: DownloadTask[]) => onRemoved(ids, removed)
  );

  React.useEffect(() => {
    if (typeof EventSource === "undefined") return undefined;
    let active = true;
    let es: EventSource | null = null;
    let reopenTimer: ReturnType<typeof setTimeout> | null = null;

    /** Buffered frames, and whether each moved only progress counters. */
    const pending = new Map<
      number,
      { task: DownloadTask; progressOnly: boolean }
    >();
    /** The newest frame the server sent for each task (never optimistic state). */
    const knownById = new Map<number, DownloadTask>();
    let timer: ReturnType<typeof setTimeout> | null = null;

    const syncKnown = (tasks: readonly DownloadTask[]) => {
      knownById.clear();
      for (const task of tasks) knownById.set(task.id, task);
    };

    const flush = (notify = false) => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (pending.size === 0) return;
      const updates = [...pending.values()];
      pending.clear();
      const progressOnly = new Set(
        updates
          .filter((update) => update.progressOnly)
          .map(({ task }) => task.id)
      );
      let nextTasks: DownloadTask[] | undefined;
      qc.setQueryData<DownloadTask[]>(["downloads"], (prev) => {
        const next = applyTaskUpdates(
          prev,
          updates.map(({ task }) => task),
          progressOnly
        );
        nextTasks = next;
        return next;
      });
      if (nextTasks && notify && active) notifyStateChange(nextTasks);
    };
    const scheduleFlush = () => {
      if (timer !== null || document.hidden) return; // Hidden tabs hold progress until visible.
      timer = setTimeout(() => flush(false), PROGRESS_FLUSH_MS);
    };
    const onVisibility = () => {
      if (!document.hidden) flush(false);
    };

    const onMessage = (ev: MessageEvent) => {
      try {
        if (typeof ev.data !== "string") return;
        const msg = parseJson(ev.data);
        if (!isDownloadEvent(msg)) return; // a frame this bundle cannot read
        if (msg.type === "snapshot") {
          flush(false);
          let nextTasks: DownloadTask[] | undefined;
          qc.setQueryData<DownloadTask[]>(["downloads"], (prev) => {
            const next = mergeDownloadSnapshot(prev, msg.tasks);
            nextTasks = next;
            return next;
          });
          syncKnown(msg.tasks);
          if (nextTasks && active) notifyStateChange(nextTasks);
          setState("live");
        } else if (msg.type === "task") {
          if (knownById.size === 0) {
            const cached = qc.getQueryData<DownloadTask[]>(["downloads"]);
            if (cached) syncKnown(cached);
          }
          const buffered = pending.get(msg.task.id);
          const known = buffered?.task ?? knownById.get(msg.task.id);
          const merged = known ? newerDownload(known, msg.task) : msg.task;
          const progressOnly = isProgressOnlyUpdate(known, msg.task);
          pending.set(msg.task.id, { task: merged, progressOnly });
          knownById.set(msg.task.id, merged);
          if (progressOnly) scheduleFlush();
          else flush(true);
        } else if (msg.type === "removed") {
          const removed = new Set(msg.ids);
          for (const id of removed) {
            pending.delete(id);
            knownById.delete(id);
          }
          flush(false);
          let nextTasks: DownloadTask[] | undefined;
          const dropped: DownloadTask[] = [];
          qc.setQueryData<DownloadTask[]>(["downloads"], (prev) => {
            if (!prev?.some((task) => removed.has(task.id))) return undefined;
            const next = prev.filter((task) => {
              if (!removed.has(task.id)) return true;
              dropped.push(task);
              return false;
            });
            nextTasks = next;
            return next;
          });
          if (nextTasks && active) notifyStateChange(nextTasks);
          if (active) notifyRemoved(msg.ids, dropped);
        }
      } catch {
        /* a frame that fails to apply is dropped like a malformed one */
      }
    };

    /** Open the stream; false when the browser cannot. */
    const open = (): boolean => {
      let stream: EventSource;
      try {
        stream = new EventSource("/api/downloads/events");
      } catch {
        return false;
      }
      es = stream;
      stream.onmessage = onMessage;
      stream.onerror = () => {
        setState("offline");
        // The browser connects again by itself unless it closed the stream.
        if (stream.readyState !== EventSource.CLOSED || reopenTimer !== null)
          return;
        reopenTimer = setTimeout(() => {
          reopenTimer = null;
          if (active) open();
        }, STREAM_REOPEN_MS);
      };
      return true;
    };

    if (!open()) {
      // A stream that cannot open falls back to polling, like one that drops.
      const fallback = setTimeout(() => setState("offline"));
      return () => clearTimeout(fallback);
    }
    document.addEventListener("visibilitychange", onVisibility);

    const connectTimeout = setTimeout(
      () =>
        setState((current) => (current === "connecting" ? "offline" : current)),
      CONNECT_TIMEOUT_MS
    );

    return () => {
      active = false;
      flush(false);
      clearTimeout(connectTimeout);
      if (reopenTimer !== null) clearTimeout(reopenTimer);
      document.removeEventListener("visibilitychange", onVisibility);
      es?.close();
    };
  }, [qc]);

  return state;
}
