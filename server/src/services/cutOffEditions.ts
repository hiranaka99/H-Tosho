/**
 * Restores the censorship edition of earlier downloads whose tag was cut off,
 * in the background: each pass looks at a few archives, asks the Doujin
 * Providers for the full tag lists of a few galleries, one at a time, and
 * leaves the rest to the next. Nothing is written but H-Tosho's own database.
 */
import { setTimeout as delay } from "node:timers/promises";
import { galleryKey } from "../contracts/doujinProviders/index.js";
import { getDoujinProvider } from "../downloader/providers.js";
import { ImagesGoneError } from "../downloader/types.js";
import { createBackoff } from "../lib/backoff.js";
import {
  noteFullTagList,
  readEarlierArchives,
  uncheckedCutOffGalleries,
} from "./galleryDuplicates.js";
import { doujinFeaturesOn } from "./settings.js";
import type { CutOffGallery } from "./statedEditions.js";

/** Tests shorten these. */
export const cutOffEditionTiming = {
  /** From startup, or from turning the doujinshi features on, to the first pass. */
  startMs: 2 * 60_000,
  /** From the end of a pass to the next. */
  intervalMs: 10 * 60_000,
  /** Between two requests to one source, which leaves its throttle to what the user does. */
  gapMs: 5_000,
};
const ARCHIVES_PER_PASS = 200;
const GALLERIES_PER_PASS = 25;

/** Galleries whose source could not answer. */
const failures = createBackoff({
  baseMs: 60 * 60_000,
  maxMs: 7 * 24 * 60 * 60_000,
});
/** Try every gallery again on the next pass, as a restart does. */
export const forgetEditionFailures = (): void => failures.clear();

/** Ask one source about its galleries. Returns how many state an edition. */
async function askSource(
  galleries: readonly CutOffGallery[],
  signal?: AbortSignal
): Promise<number> {
  let restored = 0;
  for (const [index, gallery] of galleries.entries()) {
    if (index) await delay(cutOffEditionTiming.gapMs, undefined, { signal });
    // The user can turn the doujinshi features off while this runs.
    if (!doujinFeaturesOn()) break;
    const { source, galleryId } = gallery;
    const key = galleryKey(source, galleryId);
    let tags: string[] | undefined;
    try {
      tags = await getDoujinProvider(source)?.getGalleryTags?.(
        galleryId,
        signal
      );
    } catch (error) {
      signal?.throwIfAborted();
      if (!(error instanceof ImagesGoneError)) {
        // Perhaps an outage or a rate limit, so the others wait for the next
        // pass, and this one longer in case it alone fails.
        failures.failed(key);
        break;
      }
      tags = [];
    }
    signal?.throwIfAborted();
    if (!tags) break;
    failures.succeeded(key);
    if (noteFullTagList(gallery, tags)) restored++;
  }
  return restored;
}

/** One pass. */
export async function restoreCutOffEditions(
  signal?: AbortSignal
): Promise<void> {
  if (!doujinFeaturesOn()) return;
  await readEarlierArchives(ARCHIVES_PER_PASS, signal);
  const bySource = Map.groupBy(
    uncheckedCutOffGalleries().filter(
      ({ source, galleryId }) =>
        !failures.waiting(galleryKey(source, galleryId))
    ),
    ({ source }) => source
  );
  const restored = await Promise.all(
    [...bySource.values()].map((galleries) =>
      askSource(galleries.slice(0, GALLERIES_PER_PASS), signal)
    )
  );
  const total = restored.reduce((sum, count) => sum + count, 0);
  if (total)
    console.log(
      `[h-tosho] restored the censorship edition of ${total} earlier download(s)`
    );
}

/** Run passes until the returned function is called, which also ends one under way before its next request. */
export function startCutOffEditions(): () => void {
  const stopped = new AbortController();
  const { signal } = stopped;
  let timer: NodeJS.Timeout | undefined;
  const schedule = (ms: number): void => {
    if (signal.aborted) return;
    timer = setTimeout(() => {
      restoreCutOffEditions(signal)
        .catch((error: unknown) => {
          if (!signal.aborted)
            console.warn("[h-tosho] restoring editions failed:", error);
        })
        .finally(() => schedule(cutOffEditionTiming.intervalMs));
    }, ms);
    timer.unref();
  };
  schedule(cutOffEditionTiming.startMs);
  return () => {
    stopped.abort();
    clearTimeout(timer);
  };
}
