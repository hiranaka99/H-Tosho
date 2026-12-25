import type { DownloadTask } from "../contracts/downloads.js";

/** Sentinel error thrown when an active download unwinds because the user paused it. */
export class DownloadPausedError extends Error {
  constructor() {
    super("Download paused");
    this.name = "DownloadPausedError";
  }
}

/** Sentinel error thrown when an active download unwinds for a clean server shutdown. */
export class DownloadShutdownError extends Error {
  constructor() {
    super("Server shutting down");
    this.name = "DownloadShutdownError";
  }
}

/** A cancellation/pause token checked across gallery resolution, image transfer, and packing. */
export interface RunContext {
  cancelled: boolean;
  paused?: boolean;
  shuttingDown?: boolean;
  controller: AbortController;
  committing: boolean;
}

/** Unwind a run the user cancelled or paused, or that the shutdown ends. The
 *  flags decide, as the signal keeps the reason of its first abort only. */
export function throwIfStopped(ctx: RunContext): void {
  if (ctx.cancelled) throw new Error("Cancelled by user");
  if (ctx.paused) throw new DownloadPausedError();
  if (ctx.shuttingDown) throw new DownloadShutdownError();
}

/** Volatile progress fields that update faster than the throttled DB write. */
type LiveFieldKeys =
  | "progressCurrent"
  | "progressTotal"
  | "speed"
  | "currentFile"
  | "bytesCurrent"
  | "bytesTotal"
  | "revision"
  | "phase";
export type LiveFields = Partial<Pick<DownloadTask, LiveFieldKeys>>;
