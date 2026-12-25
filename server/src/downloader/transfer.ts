import fs from "node:fs";
import path from "node:path";
import type { DoujinGallery } from "./types.js";
import type { DownloaderSettings } from "../services/settings.js";
import { mapLimit, sleep } from "../lib/http.js";
import { extFromUrl, padPage } from "./util.js";
import { createPageTransfer } from "./pageTransfer.js";
import { throwIfStopped, type RunContext, type LiveFields } from "./runtime.js";
import { isRecord } from "../contracts/guards.js";
export async function downloadPages(
  gallery: DoujinGallery,
  taskId: number,
  settings: DownloaderSettings,
  ctx: RunContext,
  tmpDir: string,
  updateProgress: (
    id: number,
    patch: LiveFields,
    options?: { persist?: boolean }
  ) => void
): Promise<{ name: string; path: string }[]> {
  const pages = gallery.pages;
  const total = pages.length;
  const concurrency = Math.max(1, settings.maxImageConcurrency || 1);
  const delay = Math.max(0, settings.requestDelayMs || 0);
  await fs.promises.mkdir(tmpDir, { recursive: true });
  const out = Array.from<{ name: string; path: string }>({ length: total });

  // Real page names (with the extension of the *downloaded* image) persist in
  // a sidecar so a resumed run never re-derives names from the static page
  // reference — E-Hentai viewer URLs end in .jpg even when the H@H image they
  // resolve to is a different format.
  const namesPath = path.join(tmpDir, "page-names.json");
  const readNames = async (): Promise<Record<string, string>> => {
    try {
      const parsed: unknown = JSON.parse(
        await fs.promises.readFile(namesPath, "utf8")
      );
      if (isRecord(parsed)) {
        const names: Record<string, string> = {};
        for (const [key, value] of Object.entries(parsed)) {
          if (typeof value === "string" && value.length > 0) names[key] = value;
        }
        return names;
      }
    } catch {
      /* no sidecar yet (or corrupt) — URL-derived names below */
    }
    return {};
  };
  const savedNames = await readNames();
  let namesDirty = false;
  let namesFlushTimer: ReturnType<typeof setTimeout> | null = null;
  let namesWriteChain: Promise<void> = Promise.resolve();
  const flushPageNames = (): Promise<void> => {
    if (namesFlushTimer) {
      clearTimeout(namesFlushTimer);
      namesFlushTimer = null;
    }
    if (!namesDirty) return namesWriteChain;
    namesDirty = false;
    const payload = JSON.stringify(savedNames);
    namesWriteChain = namesWriteChain.then(async () => {
      try {
        const tmp = `${namesPath}.tmp`;
        await fs.promises.writeFile(tmp, payload);
        await fs.promises.rename(tmp, namesPath);
      } catch {
        /* best-effort: resume falls back to URL-derived names */
      }
      return undefined;
    });
    return namesWriteChain;
  };
  const recordPageName = (index: number, name: string): void => {
    savedNames[String(index)] = name;
    namesDirty = true;
    if (!namesFlushTimer) {
      namesFlushTimer = setTimeout(() => {
        void flushPageNames();
      }, 750);
      namesFlushTimer.unref?.();
    }
  };

  // Resume-from-partial: page files from an earlier attempt live in tmpDir as
  // bare index names ("0", "1", …). Trust only a consecutive prefix starting
  // at index 0 — parallel workers can leave interior holes, so anything past
  // the first missing file is re-downloaded (overwriting a stale extra file
  // is harmless). Valid files become part of the result without a re-fetch.
  // Pages land complete-or-absent (fetch writes to `i.part`, atomic rename to
  // `i`), so an interrupted fetch never shows up here — leftover `.part`
  // files are simply never counted.
  const pageBytes = Array.from({ length: total }, () => ({
    received: 0,
    /** The length the server reported, when it did. */
    size: null as number | null,
    done: false,
  }));
  let resumed = 0;
  let prefixLen = 0;
  try {
    const existingNames = new Set(await fs.promises.readdir(tmpDir));
    while (prefixLen < total && existingNames.has(String(prefixLen)))
      prefixLen++;
  } catch {
    /* empty or unreadable scratch dir — start from page 0 */
  }
  if (prefixLen > 0) {
    const indices = Array.from({ length: prefixLen }, (_, idx) => idx);
    const sizes = await mapLimit(indices, 16, async (idx) => {
      try {
        const st = await fs.promises.stat(path.join(tmpDir, String(idx)));
        return st.isFile() && st.size > 0 ? st.size : 0;
      } catch {
        return 0;
      }
    });
    for (const size of sizes) {
      if (size <= 0) break;
      pageBytes[resumed] = { received: size, size, done: true };
      out[resumed] = {
        name:
          savedNames[String(resumed)] ??
          `${padPage(resumed + 1, total)}.${extFromUrl(pages[resumed])}`,
        path: path.join(tmpDir, String(resumed)),
      };
      resumed++;
    }
  }

  /** The run's progress; a page of unknown size counts as an average one. */
  const totals = () => {
    let completed = 0;
    let completedBytes = 0;
    let inflightBytes = 0;
    let pendingBytes = 0;
    let unknown = 0;
    for (const { received, size, done } of pageBytes) {
      if (done) {
        completed++;
        completedBytes += received;
      } else if (size === null) {
        unknown++;
        inflightBytes += received;
      } else {
        inflightBytes += Math.min(received, size);
        pendingBytes += size;
      }
    }
    const current = completedBytes + inflightBytes;
    const average = completed > 0 ? completedBytes / completed : 0;
    return {
      progressCurrent: completed,
      progressTotal: total,
      bytesCurrent: current,
      bytesTotal: Math.max(
        Math.round(completedBytes + pendingBytes + unknown * average),
        current
      ),
    };
  };

  // Speed is measured from the resumed total, so a resume shows no spike.
  let speed = 0;
  let measuredAt = Date.now();
  let measuredBytes = totals().bytesCurrent;
  // Pages download concurrently, so the raw "last network event" would make
  // the label bounce backwards within the in-flight window (e.g. a late chunk
  // from page 83 after page 87). Track the frontier — the highest page index
  // touched so far — which only ever moves forward.
  let frontier = resumed;
  const report = (): void => {
    const progress = totals();
    const now = Date.now();
    if (now - measuredAt >= 100) {
      const latest = Math.max(
        0,
        ((progress.bytesCurrent - measuredBytes) * 1000) / (now - measuredAt)
      );
      speed = speed === 0 ? latest : speed * 0.6 + latest * 0.4;
      measuredAt = now;
      measuredBytes = progress.bytesCurrent;
    }
    updateProgress(taskId, {
      ...progress,
      speed: Math.round(speed),
      currentFile: `Page ${frontier}/${total}`,
    });
  };

  // Emit resumed progress immediately so the UI shows already-saved pages/bytes
  // right away instead of flashing 0 of N until the next page finishes.
  if (resumed > 0 && resumed < total) report();

  let nextIndex = resumed;
  const transferPage = createPageTransfer(gallery, ctx.controller.signal);
  const worker = async (): Promise<void> => {
    while (true) {
      throwIfStopped(ctx);
      if (ctx.controller.signal.aborted) return;
      const i = nextIndex++;
      if (i >= total) break;
      const filePath = path.join(tmpDir, String(i));
      const page = pageBytes[i];
      const { bytes, ext } = await transferPage(i, filePath, {
        onAttemptStart: () => {
          page.received = 0;
        },
        onProgress: (received, totalBytes) => {
          page.received = received;
          if (totalBytes) page.size = totalBytes;
          frontier = Math.max(frontier, i + 1);
          report();
        },
        onDiscard: () => {
          page.received = 0;
        },
      });
      const name = `${padPage(i + 1, total)}.${ext}`;
      out[i] = { name, path: filePath };
      recordPageName(i, name);
      page.received = bytes;
      page.done = true;
      frontier = Math.max(frontier, i + 1);
      report();
      if (delay > 0 && nextIndex < total)
        await sleep(delay, ctx.controller.signal);
    }
  };

  const workers = Array.from({ length: Math.min(concurrency, total) }, () =>
    worker().catch((error: unknown) => {
      ctx.controller.abort(error);
      throw error;
    })
  );
  const settled = await Promise.allSettled(workers);
  await flushPageNames();
  const failed = settled.find(
    (result): result is PromiseRejectedResult => result.status === "rejected"
  );
  if (failed) throw failed.reason;
  updateProgress(
    taskId,
    { ...totals(), speed: 0, currentFile: null },
    { persist: true }
  );
  return out;
}
