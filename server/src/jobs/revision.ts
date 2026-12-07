import { topicRevision, trackTopic } from "../db/revisions.js";

/**
 * Task change tracking. Every write to a Task row (the `jobs` table) bumps
 * the Task revision, whichever module makes it: the queue (enqueue, claim,
 * progress, Settle, cancel, dismiss, restore, retry, clear), job-type modules
 * that write recorded state directly (Protected Merge, context updates), and
 * the Kavita connection swap. Writers never bump it by hand.
 *
 * Equal revisions mean no Task row changed in between, so anything built from
 * Task rows (the Task list reply, a cache of hydrated Tasks) can be reused
 * until the revision moves. It only grows and is per process; see
 * `db/revisions.ts`. A cache of single Tasks can instead listen for the
 * individual rows written, with `onTaskRowChange`.
 */
const TASKS = "module:tasks";
const rowListeners = new Set<(id: number) => void>();
trackTopic(
  TASKS,
  (["INSERT", "UPDATE", "DELETE"] as const).map((event) => ({
    table: "jobs",
    event,
    rowId: event === "DELETE" ? "OLD.id" : "NEW.id",
  })),
  (id) => {
    for (const listener of rowListeners) listener(id);
  }
);

/**
 * Call `listener` with the id of every Task row written from now on,
 * including writes that later roll back. Returns the unsubscribe function.
 */
export function onTaskRowChange(listener: (id: number) => void): () => void {
  rowListeners.add(listener);
  return () => {
    rowListeners.delete(listener);
  };
}

/** The latest write to any Task row. */
export function taskRevision(): number {
  return topicRevision(TASKS);
}

/**
 * The latest write the Task list reply depends on: Task rows, plus the sync
 * history that names series a Task only knows by id.
 */
export function taskListRevision(): number {
  return topicRevision(TASKS, "sync_history");
}
