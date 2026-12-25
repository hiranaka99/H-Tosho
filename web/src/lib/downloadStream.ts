/* oxlint-disable unicorn/require-post-message-target-origin -- BroadcastChannel is origin-scoped and takes one argument. */
import { isDownloadTask } from "../../../server/src/contracts/downloads";
import {
  anyOf,
  arrayOf,
  isNumber,
  isRecord,
  literal,
  objectOf,
  parseJson,
  type Guard,
} from "../../../server/src/contracts/guards";
import type { DownloadEvent, DownloadTask } from "./api/downloads";

/**
 * One frame of the download stream. Checked because tabs of different versions
 * share frames over the BroadcastChannel.
 */
const isDownloadEvent: Guard<DownloadEvent> = anyOf(
  objectOf({ type: literal("snapshot"), tasks: arrayOf(isDownloadTask) }),
  objectOf({ type: literal("task"), task: isDownloadTask }),
  objectOf({ type: literal("removed"), ids: arrayOf(isNumber) })
);

const CHANNEL = "h-tosho:download-events";
const CONNECT_TIMEOUT_MS = 1_350;
/** Retry only when the browser has given up reconnecting. */
export const STREAM_REOPEN_MS = 5_000;

function openStream(deliver: (frame: DownloadEvent | "offline") => void) {
  let stream: EventSource | undefined;
  let retry: ReturnType<typeof setTimeout> | undefined;
  const open = () => {
    try {
      stream = new EventSource("/api/downloads/events");
    } catch {
      retry = setTimeout(() => deliver("offline"));
      return;
    }
    stream.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (typeof data !== "string") return;
      const frame = parseJson(data);
      if (isDownloadEvent(frame)) deliver(frame);
    });
    stream.addEventListener("error", () => {
      deliver("offline");
      if (stream?.readyState === EventSource.CLOSED && retry === undefined) {
        retry = setTimeout(() => {
          retry = undefined;
          open();
        }, STREAM_REOPEN_MS);
      }
    });
  };
  open();
  return () => {
    clearTimeout(retry);
    stream?.close();
  };
}

/** Queue for the origin's exclusive lock. Closing or crashing releases it to
 * the next tab, whose new stream starts everyone on a fresh snapshot. */
export function subscribeDownloadStream(
  receive: (frame: DownloadEvent) => void,
  snapshot: () => DownloadTask[],
  offline: () => void
) {
  const controller = new AbortController();
  const { signal } = controller;
  let channel: BroadcastChannel | undefined;
  let close: (() => void) | undefined;
  let live = false;
  let timeout = setTimeout(offline, CONNECT_TIMEOUT_MS);
  const accept = (frame: DownloadEvent | "offline") => {
    if (frame === "offline") {
      live = false;
      offline();
      return;
    }
    if (frame.type === "snapshot") {
      clearTimeout(timeout);
      live = true;
    }
    receive(frame);
  };

  const lead = (bus: BroadcastChannel) => {
    if (signal.aborted) return undefined;
    live = false;
    const publish = (frame: DownloadEvent | "offline") => {
      bus.postMessage(frame);
      accept(frame);
    };
    clearTimeout(timeout);
    timeout = setTimeout(() => publish("offline"), CONNECT_TIMEOUT_MS);
    close = openStream(publish);
    return new Promise<void>((resolve) => {
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };

  const join = async () => {
    if (!navigator.locks || typeof BroadcastChannel === "undefined") {
      close = openStream(accept);
      return;
    }
    const bus = new BroadcastChannel(CHANNEL);
    channel = bus;
    bus.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (close) {
        // Only the lock holder has a stream. Share its server view with
        // late joiners, including progress buffered while it was hidden.
        if (data === "join" && live)
          bus.postMessage({
            type: "snapshot",
            tasks: snapshot(),
            replay: true,
          });
        return;
      }
      if (data === "offline") {
        accept(data);
        return;
      }
      // Replaying into live tabs could overwrite their optimistic controls.
      if (live && isRecord(data) && data.replay === true) return;
      if (isDownloadEvent(data) && (live || data.type === "snapshot"))
        accept(data);
    });
    bus.postMessage("join");
    await navigator.locks.request(CHANNEL, { signal }, () => lead(bus));
  };
  void join().catch(() => {
    // Storage restrictions can deny either API even when it exists.
    if (signal.aborted) return;
    channel?.close();
    close = openStream(accept);
  });
  return () => {
    clearTimeout(timeout);
    close?.();
    channel?.close();
    controller.abort();
  };
}
