import { sleep, type StreamProgressHandlers } from "../lib/http.js";
import {
  errorRetryAfterMs,
  fetchCandidatesToFileWithRetry,
  isRouteRefreshableError,
  isTransientError,
  jitterDelay,
  resolvePageCandidates,
} from "./requests.js";
import type { DoujinGallery } from "./types.js";
import { extFromUrl } from "./util.js";

interface PageProgress extends StreamProgressHandlers {
  /** Drop the failed transfer's partial bytes before waiting or changing routes. */
  onDiscard?: () => void;
}

type PageTransfer = (
  index: number,
  destination: string,
  progress?: PageProgress
) => Promise<{ bytes: number; ext: string }>;

const PROVIDER_BACKOFF_MS = [2_000, 6_000, 15_000];

function retryDelay(error: unknown, baseMs: number): number {
  const advised = errorRetryAfterMs(error);
  return advised === null ? jitterDelay(baseMs) : Math.max(advised, 250);
}

function pageError(error: unknown, index: number): Error {
  return error instanceof Error
    ? error
    : new Error(`Failed to download page ${index + 1}`);
}

/** Share one transfer function across the workers of a single gallery run. */
export function createPageTransfer(
  gallery: DoujinGallery,
  signal: AbortSignal
): PageTransfer {
  const download = gallery.downloadPage?.bind(gallery);
  if (!download) return createMirrorTransfer(gallery, signal);

  // The provider owns node selection and validation. A stale H@H node can
  // be replaced immediately, while transient failures need backoff.
  return async (index, destination, progress = {}) => {
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      try {
        const { bytes, ext } = await download(index, destination, {
          forceRefresh: attempt > 0,
          signal,
          onAttemptStart: progress.onAttemptStart,
          onProgress: progress.onProgress,
        });
        return { bytes, ext: ext || extFromUrl(gallery.pages[index]) };
      } catch (error) {
        progress.onDiscard?.();
        signal.throwIfAborted();
        const delay = PROVIDER_BACKOFF_MS[attempt];
        if (delay === undefined) throw pageError(error, index);
        if (isTransientError(error)) {
          await sleep(retryDelay(error, delay), signal);
        } else if (!isRouteRefreshableError(error)) {
          throw pageError(error, index);
        }
      }
    }
  };
}

function createMirrorTransfer(
  gallery: DoujinGallery,
  signal: AbortSignal
): PageTransfer {
  const headers = {
    "User-Agent":
      "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 H-Tosho/1.0",
    ...gallery.requestHeaders,
  };
  let preferredMirror = 0;
  return async (index, destination, progress = {}) => {
    let lastError: unknown;
    for (const forceRefresh of [false, true]) {
      const candidates = await resolvePageCandidates(
        gallery,
        index,
        forceRefresh,
        signal
      );
      signal.throwIfAborted();
      if (!candidates.length) break;
      try {
        // Another worker may have found a better mirror during resolution.
        // A fresh route always starts at its own primary.
        const result = await fetchCandidatesToFileWithRetry(
          candidates,
          headers,
          destination,
          progress,
          signal,
          forceRefresh ? 0 : preferredMirror
        );
        preferredMirror = result.index;
        return { bytes: result.bytes, ext: extFromUrl(result.url) };
      } catch (error) {
        progress.onDiscard?.();
        signal.throwIfAborted();
        lastError = error;
        if (forceRefresh || !gallery.resolvePageUrl) break;
        // Only the last mirror failure decides whether to re-resolve.
        if (isRouteRefreshableError(error)) continue;
        if (!isTransientError(error)) break;
        await sleep(retryDelay(error, 15_000), signal);
      }
    }
    throw pageError(lastError, index);
  };
}
