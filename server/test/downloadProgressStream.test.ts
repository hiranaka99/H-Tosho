import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, afterEach, test } from "node:test";
import { sql } from "drizzle-orm";
import type { DownloadTask } from "../src/contracts/downloads.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-download-progress-")
);
const outputDir = path.join(dataDir, "output");
process.env.HTOSHO_DATA_DIR = dataDir;

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb, getDb } = await import("../src/db/index.js");
const { DownloadQueue, downloadQueue } =
  await import("../src/downloader/engine.js");
const { api } = await import("../src/routes/api/downloads.js");
const { getDownloaderSettings, setDownloaderSettings, setDoujinFeatures } =
  await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const originalHitomi = doujinProviders.hitomi;
const originalFetch = globalThis.fetch;

initDb();
setDoujinFeatures(true);
afterEach(() => {
  globalThis.fetch = originalFetch;
});
after(() => {
  doujinProviders.hitomi = originalHitomi;
});

type Queue = InstanceType<typeof DownloadQueue>;
type Frame = { at: number; task: DownloadTask };

const CHUNK = Buffer.alloc(100, 1);
/** The progress broadcast interval the browser folds at. */
const PROGRESS_INTERVAL_MS = 200;
/** Slack for millisecond clock rounding between the queue's clock and ours. */
const CLOCK_SLACK_MS = 10;

function newQueue(): Queue {
  return new DownloadQueue(() => ({
    downloadDirectory: outputDir,
    format: "folder",
    maxConcurrentDownloads: 1,
    maxImageConcurrency: 1,
    requestDelayMs: 0,
    autoSyncKavita: false,
    nhentaiApiKey: "",
    nhentaiBannedTags: [],
    hitomiBannedTags: [],
    ehentaiBannedTags: [],
  }));
}

function stubSinglePageGallery(): void {
  doujinProviders.hitomi = {
    ...originalHitomi,
    async getGallery(idOrUrl) {
      return {
        source: "hitomi",
        galleryId: idOrUrl,
        title: `Progress ${idOrUrl}`,
        tags: [],
        artists: [],
        pages: ["https://example.test/page.jpg"],
      };
    },
  };
}

/**
 * Serve the page as a body whose chunks are produced by `script`, which
 * receives a `push` for one chunk and an `end`. Stops when the download aborts.
 */
function stubStreamingPage(
  script: (io: {
    push: () => void;
    end: () => void;
    aborted: () => boolean;
  }) => Promise<void>
): void {
  globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
    const signal = init?.signal ?? undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        let done = false;
        const aborted = () => done || Boolean(signal?.aborted);
        signal?.addEventListener("abort", () => {
          if (done) return;
          done = true;
          controller.error(signal.reason);
        });
        void script({
          push: () => {
            if (!aborted()) controller.enqueue(new Uint8Array(CHUNK));
          },
          end: () => {
            if (aborted()) return;
            done = true;
            controller.close();
          },
          aborted,
        });
      },
    });
    return new Response(body, { headers: { "content-type": "image/jpeg" } });
  }) as typeof fetch;
}

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));

function record(
  queue: Queue,
  id: () => number | null
): {
  frames: Frame[];
  stop: () => void;
} {
  const frames: Frame[] = [];
  const stop = queue.subscribe((task) => {
    if (task.id === id()) frames.push({ at: Date.now(), task });
  });
  return { frames, stop };
}

function waitFor(
  queue: Queue,
  predicate: (task: DownloadTask) => boolean
): Promise<DownloadTask> {
  return new Promise((resolve) => {
    const stop = queue.subscribe((task) => {
      if (predicate(task)) {
        stop();
        resolve(task);
      }
    });
  });
}

/** Two frames differ only in progress counters (bytes, pages, speed, label). */
function progressOnly(previous: DownloadTask, next: DownloadTask): boolean {
  return (
    previous.status === next.status &&
    previous.phase === next.phase &&
    previous.errorCode === next.errorCode &&
    previous.errorMessage === next.errorMessage &&
    JSON.stringify(previous.state) === JSON.stringify(next.state)
  );
}

test("progress-only updates for a task arrive no more often than every 200 ms", async () => {
  stubSinglePageGallery();
  // ~1.2 s of steady chunks every 20 ms: far more often than the interval.
  stubStreamingPage(async ({ push, end, aborted }) => {
    for (let i = 0; i < 60 && !aborted(); i++) {
      push();
      await delay(20);
    }
    end();
  });
  const queue = newQueue();
  let id: number | null = null;
  const { frames, stop } = record(queue, () => id);
  try {
    const completed = waitFor(
      queue,
      (t) => t.id === id && t.status === "completed"
    );
    id = queue.enqueue("hitomi", "steady", null, "folder");
    await completed;

    const gaps: number[] = [];
    for (let i = 1; i < frames.length; i++) {
      if (progressOnly(frames[i - 1].task, frames[i].task))
        gaps.push(frames[i].at - frames[i - 1].at);
    }
    // A 1.2 s stream at 200 ms must still show several progress steps.
    assert.ok(
      gaps.length >= 3,
      `expected progress frames, got ${gaps.join(", ")}`
    );
    for (const gap of gaps)
      assert.ok(
        gap >= PROGRESS_INTERVAL_MS - CLOCK_SLACK_MS,
        `progress frames ${gap} ms apart (all gaps: ${gaps.join(", ")})`
      );
    // The page's last bytes are not lost to the throttle: the packing phase
    // change carries them at once.
    const packing = frames.find((f) => f.task.phase === "packing")!.task;
    assert.equal(packing.bytesCurrent, 60 * CHUNK.length);
  } finally {
    stop();
    await queue.shutdown();
  }
});

/**
 * One chunk after the first progress interval, then four more at once, then a
 * stall until the download is stopped. The four arrive inside a throttle
 * interval, so they are the latest progress that must not be lost.
 */
function stubBurstThenStall(stallMs: number): void {
  stubStreamingPage(async ({ push, end, aborted }) => {
    await delay(PROGRESS_INTERVAL_MS + 50);
    push();
    await delay(20);
    for (let i = 0; i < 4; i++) push();
    for (let waited = 0; waited < stallMs && !aborted(); waited += 20)
      await delay(20);
    push();
    end();
  });
}

const BURST_BYTES = 5 * CHUNK.length;

test(
  "a download queued and completed before the next pull still delivers its transitions",
  { timeout: 5000 },
  async (t) => {
    const settings = getDownloaderSettings();
    setDownloaderSettings({
      ...settings,
      downloadDirectory: outputDir,
      requestDelayMs: 0,
    });
    stubSinglePageGallery();
    stubStreamingPage(async ({ push, end }) => {
      push();
      end();
    });
    const stream = await api.request("/downloads/events");
    const reader = stream.body!.getReader();
    t.after(async () => {
      await reader.cancel();
      setDownloaderSettings(settings);
    });
    const complete = waitFor(
      downloadQueue,
      (task) => task.galleryId === "fast-sse" && task.status === "completed"
    );
    const id = downloadQueue.enqueue("hitomi", "fast-sse", null, "folder");
    await complete;
    await reader.read(); // Initial snapshot.
    const phases: string[] = [];
    do {
      const text = new TextDecoder().decode((await reader.read()).value);
      const { task } = JSON.parse(text.slice(6)) as { task: DownloadTask };
      assert.equal(task.id, id);
      phases.push(task.state.type);
    } while (phases.at(-1) !== "completed");
    assert.equal(phases[0], "queued");
    assert.ok(phases.includes("downloading"));
  }
);

test(
  "a slow SSE reader gets the snapshot, transitions and only the latest progress per download",
  { timeout: 5000 },
  async (t) => {
    const settings = getDownloaderSettings();
    setDownloaderSettings({
      ...settings,
      downloadDirectory: outputDir,
      maxConcurrentDownloads: 1,
      requestDelayMs: 0,
    });
    stubSinglePageGallery();
    stubBurstThenStall(10000);
    const abort = new AbortController();
    const events = await api.request("/downloads/events", {
      signal: abort.signal,
    });
    const reader = events.body!.getReader();
    const read = async () => {
      const text = new TextDecoder().decode((await reader.read()).value);
      assert.match(text, /^data: .*\n\n$/);
      return JSON.parse(text.slice(6)) as {
        type: string;
        task: DownloadTask;
        ids: number[];
      };
    };
    const id = downloadQueue.enqueue("hitomi", "slow-sse", null, "folder");
    const other = downloadQueue.enqueue("hitomi", "other-sse", null, "folder");
    t.after(async () => {
      abort.abort();
      await reader.cancel();
      downloadQueue.cancel(other);
      downloadQueue.cancel(id);
      setDownloaderSettings(settings);
    });
    downloadQueue.pause(other);
    const latest = await waitFor(
      downloadQueue,
      (task) => task.id === id && task.bytesCurrent === BURST_BYTES
    );
    assert.equal((await read()).type, "snapshot");
    const updates: DownloadTask[] = [];
    do {
      updates.push((await read()).task);
    } while (updates.at(-1)?.bytesCurrent !== BURST_BYTES);
    assert.deepEqual(
      updates.filter((task) => task.id === other).map((task) => task.status),
      ["queued", "paused"]
    );
    const progress = updates.filter(
      (task) => task.id === id && task.state.type === "downloading"
    );
    assert.equal(progress.length, 1);
    assert.deepEqual(progress[0], latest);

    downloadQueue.cancel(other);
    assert.equal(downloadQueue.remove(other), true);
    assert.deepEqual(await read(), { type: "removed", ids: [other] });
  }
);

test(
  "SSE evicts a stalled reader after 30 seconds and keeps a draining peer alive",
  { timeout: 3000 },
  async (t) => {
    t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
    const open = async () => {
      const response = await api.request("/downloads/events");
      const reader = response.body!.getReader();
      t.after(() => reader.cancel());
      return reader;
    };
    const stalled = await open();
    const healthy = await open();
    assert.equal((await healthy.read()).done, false);
    for (let i = 0; i < 3; i++) {
      const heartbeat = healthy.read();
      await Promise.resolve();
      t.mock.timers.tick(15_000);
      assert.equal(
        new TextDecoder().decode((await heartbeat).value),
        ": ping\n\n"
      );
      if (i === 1) assert.equal((await stalled.read()).done, true);
    }
    t.mock.timers.tick(30_000);
    assert.equal((await healthy.read()).done, true);
  }
);

test("SSE caps simultaneous clients and releases slots on cancel, abort and timeout", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const abort = new AbortController();
  const open = async (signal?: AbortSignal) => {
    const response = await api.request("/downloads/events", { signal });
    t.after(async () => {
      if (!response.body?.locked) await response.body?.cancel();
    });
    return response;
  };
  const first = await open(abort.signal);
  const second = await open();
  for (let i = 2; i < 32; i++) assert.equal((await open()).status, 200);
  assert.equal((await open()).status, 503);
  abort.abort();
  assert.equal(await first.text(), "");
  assert.equal((await open()).status, 200);
  await second.body!.cancel();
  assert.equal((await open()).status, 200);
  assert.equal((await open()).status, 503);
  t.mock.timers.tick(30_000);
  assert.equal((await open()).status, 200);
});

test("SSE closes a reader overwhelmed by distinct downloads even before the deadline", async (t) => {
  const events = await api.request("/downloads/events");
  const reader = events.body!.getReader();
  t.after(async () => {
    await reader.cancel();
    getDb().run(
      sql`DELETE FROM download_queue WHERE gallery_id LIKE 'overload-%'`
    );
  });
  assert.equal((await reader.read()).done, false);
  getDb().run(sql`
    WITH RECURSIVE batch(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM batch WHERE n < 4097)
    INSERT INTO download_queue (source, gallery_id, status, output_format)
    SELECT 'hitomi', 'overload-' || n, 'queued', 'folder' FROM batch
  `);
  assert.equal(downloadQueue.pauseAll().length, 4097);
  assert.equal((await reader.read()).done, true);
});

test("the latest progress arrives even when the transfer goes quiet", async () => {
  stubSinglePageGallery();
  stubBurstThenStall(1000);
  const queue = newQueue();
  let id: number | null = null;
  const { frames, stop } = record(queue, () => id);
  try {
    const completed = waitFor(
      queue,
      (t) => t.id === id && t.status === "completed"
    );
    const firstBytes = waitFor(queue, (t) => t.id === id && t.bytesCurrent > 0);
    id = queue.enqueue("hitomi", "burst", null, "folder");
    const first = await firstBytes;
    assert.ok(first.bytesCurrent < BURST_BYTES, "burst arrived as one frame");
    // Well inside the stall: the burst's last chunk must already be shown.
    await delay(600);
    const shown = frames[frames.length - 1].task;
    assert.equal(shown.status, "downloading");
    assert.equal(shown.bytesCurrent, BURST_BYTES);
    await completed;
  } finally {
    stop();
    await queue.shutdown();
  }
});

test("a state change arrives immediately and carries the latest progress", async () => {
  stubSinglePageGallery();
  stubBurstThenStall(10_000);
  const queue = newQueue();
  let id: number | null = null;
  const { frames, stop } = record(queue, () => id);
  try {
    const firstBytes = waitFor(queue, (t) => t.id === id && t.bytesCurrent > 0);
    id = queue.enqueue("hitomi", "pause", null, "folder");
    await firstBytes;
    // Pause inside the throttle interval that is holding the burst back.
    // Timers fire in deadline order, so this runs before the held progress.
    await delay(PROGRESS_INTERVAL_MS - 60);
    const lastShown = frames[frames.length - 1].task;
    assert.ok(
      lastShown.bytesCurrent < BURST_BYTES,
      "the burst was not held back by the throttle"
    );
    const pausedFrame = waitFor(
      queue,
      (t) => t.id === id && t.status === "paused"
    );
    const pausedAt = Date.now();
    assert.equal(queue.pause(id!), true);
    const paused = await pausedFrame;
    const arrival = frames.find((f) => f.task === paused)!.at;

    assert.ok(
      arrival - pausedAt < 50,
      `paused frame took ${arrival - pausedAt} ms`
    );
    assert.equal(paused.bytesCurrent, BURST_BYTES);
  } finally {
    stop();
    if (id !== null) queue.cancel(id);
    await queue.shutdown();
  }
});
