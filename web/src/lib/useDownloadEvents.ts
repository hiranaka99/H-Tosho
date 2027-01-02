import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { DownloadEvent, DownloadTask } from "./api/downloads";
import { subscribeDownloadStream } from "./downloadStream";
import { isProgressOnlyUpdate } from "../../../server/src/contracts/downloads";
import {
  applyTaskUpdates,
  mergeDownloadSnapshot,
  newerDownload,
} from "./downloadEventBuffer";
import { queryKeys } from "./queryKeys";

/** Leave all six HTTP/1.1 connections free during the initial route load. */
const STARTUP_DELAY_MS = 200;

/** Progress-only ticks (the server sends one per task at most every 200ms) are
 * folded into the cache at most this often. */
const PROGRESS_FLUSH_MS = 200;

/**
 * `disabled`: no stream or polling while doujinshi features are off.
 * `connecting`: waiting for the stream's first snapshot (no REST fetch yet).
 * `live`: the stream delivered a snapshot and is folding updates into the cache.
 * `offline`: the stream is down or unsupported — callers poll instead.
 */
export type DownloadStreamState =
  "disabled" | "connecting" | "live" | "offline";

/**
 * Fold the download event stream into the `['downloads']` cache, so the UI is
 * live without polling. Progress-only ticks are buffered, and held while the
 * tab is hidden; they move just the counters, so a Download Phase shown ahead
 * of the server waits for the frame that really changes it.
 *
 * EventSource reconnects by itself after a dropped connection (`offline`
 * meanwhile, so callers can poll). It gives up for good on an HTTP error, such
 * as a proxy answering for a restarting server, so such a stream is reopened.
 */
export function useDownloadEvents(
  onStateChange: (tasks: DownloadTask[]) => void,
  onRemoved: (ids: readonly number[], removed: DownloadTask[]) => void,
  enabled = true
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
    if (!enabled || typeof EventSource === "undefined") return undefined;
    let active = true;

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
      const nextTasks = qc.setQueryData<DownloadTask[]>(
        queryKeys.downloads(),
        (prev) =>
          applyTaskUpdates(
            prev,
            updates.map(({ task }) => task),
            progressOnly
          )
      );
      if (nextTasks && notify && active) notifyStateChange(nextTasks);
    };
    const scheduleFlush = () => {
      if (timer !== null || document.hidden) return; // Hidden tabs hold progress until visible.
      timer = setTimeout(() => flush(false), PROGRESS_FLUSH_MS);
    };
    const onVisibility = () => {
      if (!document.hidden) flush(false);
    };

    const onMessage = (msg: DownloadEvent) => {
      try {
        if (msg.type === "snapshot") {
          flush(false);
          const nextTasks = qc.setQueryData<DownloadTask[]>(
            queryKeys.downloads(),
            (prev) => mergeDownloadSnapshot(prev, msg.tasks)
          );
          syncKnown(msg.tasks);
          if (nextTasks && active) notifyStateChange(nextTasks);
          setState("live");
        } else if (msg.type === "task") {
          if (knownById.size === 0) {
            const cached = qc.getQueryData<DownloadTask[]>(
              queryKeys.downloads()
            );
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
          const dropped: DownloadTask[] = [];
          const nextTasks = qc.setQueryData<DownloadTask[]>(
            queryKeys.downloads(),
            (prev) => {
              if (!prev?.some((task) => removed.has(task.id))) return undefined;
              return prev.filter((task) => {
                if (!removed.has(task.id)) return true;
                dropped.push(task);
                return false;
              });
            }
          );
          if (nextTasks && active) notifyStateChange(nextTasks);
          if (active) notifyRemoved(msg.ids, dropped);
        }
      } catch (error) {
        console.error("A download update could not be applied", error);
      }
    };

    let unsubscribe: (() => void) | undefined;
    const subscribe = () => {
      unsubscribe = subscribeDownloadStream(
        onMessage,
        () => [...knownById.values()].toSorted((a, b) => b.id - a.id),
        () => setState("offline")
      );
    };
    const manager =
      window.location.pathname === "/downloader" &&
      new URLSearchParams(window.location.search).get("tab") === "downloads";
    let startup: ReturnType<typeof setTimeout> | undefined;
    if (manager) subscribe();
    else startup = setTimeout(subscribe, STARTUP_DELAY_MS);

    // A cached page must relinquish the lock and rejoin on restoration.
    const stop = () => {
      clearTimeout(startup);
      unsubscribe?.();
    };
    const restore = (event: PageTransitionEvent) => {
      if (event.persisted) subscribe();
    };
    window.addEventListener("pagehide", stop);
    window.addEventListener("pageshow", restore);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      active = false;
      flush(false);
      stop();
      window.removeEventListener("pagehide", stop);
      window.removeEventListener("pageshow", restore);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [qc, enabled]);

  return enabled ? state : "disabled";
}
