import { errMsg } from "../lib/errors.js";
import {
  fetchToFileStreaming,
  HttpStatusError,
  sleep,
  type StreamProgressHandlers,
} from "../lib/http.js";
import type { DoujinGallery } from "./types.js";
import {
  downloadSourceError,
  type DownloadErrorCode,
} from "../contracts/downloads.js";
import { EhentaiUpstreamError } from "./ehentaiClient.js";

/**
 * The wait before a retry: what the upstream asked for, else the base delay
 * with ±20% jitter, so concurrent workers do not stampede a CDN in lockstep.
 */
export function retryDelay(advisedMs: number | null, baseMs: number): number {
  return advisedMs === null
    ? Math.round(baseMs * (0.8 + Math.random() * 0.4))
    : Math.max(advisedMs, 250);
}

/** Statuses worth retrying: a timeout, a rate limit or a server-side error. */
const isTransientStatus = (status: number): boolean =>
  status === 408 || status === 429 || (status >= 500 && status <= 504);

/** Extract any upstream-advised Retry-After delay (ms) carried by an error. */
export function errorRetryAfterMs(err: unknown): number | null {
  if (err instanceof HttpStatusError) return err.retryAfterMs;
  if (err instanceof EhentaiUpstreamError) return err.retryAfterMs;
  return null;
}

/** True when a failure indicates a stale/rotated CDN route (404/410 or unexpected HTML)
 *  that is worth refreshing immediately via `resolvePageUrl(..., { forceRefresh: true })`. */
export function isRouteRefreshableError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof EhentaiUpstreamError) {
    if (err.kind === "quota" || err.kind === "denied" || err.kind === "blocked")
      return false;
    return err.status === 404 || err.status === 410 || err.kind === "parse";
  }
  if (err instanceof HttpStatusError)
    return err.status === 404 || err.status === 410;
  return /HTTP (?:404|410)\b|unexpected HTML response/i.test(err.message);
}

/** True when a fetch error is transient (worth retrying with backoff). */
export function isTransientError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err instanceof EhentaiUpstreamError) {
    // A ban outlasts every wait a retry here would make.
    if (
      err.kind === "quota" ||
      err.kind === "denied" ||
      err.kind === "blocked" ||
      err.kind === "banned" ||
      err.kind === "parse"
    )
      return false;
    if (err.kind === "timeout" || err.kind === "rate-limited") return true;
    // `unavailable` with a 4xx status (e.g. 404 removed gallery) is permanent; 5xx/connection blips are transient.
    return err.status === null || isTransientStatus(err.status);
  }
  if (err instanceof HttpStatusError) return isTransientStatus(err.status);
  const m = /HTTP (\d{3})/.exec(err.message);
  if (m) return isTransientStatus(Number(m[1]));
  return /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN|socket hang up|network|aborted|timed?\s*out|ENOTFOUND|Incomplete download|Empty response|other side closed|terminated/i.test(
    err.message
  );
}

/**
 * Download one page across an ordered list of mirror candidates, rotating
 * through every remaining mirror within each retry round before sleeping.
 * Permanently failing (non-transient) mirrors are dropped after their first
 * failure so healthy fallback mirrors are reached on the first round.
 */
export async function fetchCandidatesToFileWithRetry(
  candidates: string[],
  headers: Record<string, string>,
  destPath: string,
  handlers: StreamProgressHandlers,
  signal?: AbortSignal,
  startIndex = 0
): Promise<{ bytes: number; url: string; index: number }> {
  const delays = [2000, 6000, 15000, 40000];
  const ordered = candidates.map((_, idx) => {
    const index = (startIndex + idx) % candidates.length;
    return { index, url: candidates[index] };
  });
  const permanentFailures = new Set<number>();
  let lastErr: unknown;

  for (let round = 0; ; round++) {
    let minRetryAfter: number | null = null;
    for (const candidate of ordered) {
      if (permanentFailures.has(candidate.index)) continue;
      signal?.throwIfAborted();
      try {
        const bytes = await fetchToFileStreaming(
          candidate.url,
          { headers, signal },
          destPath,
          handlers,
          30_000,
          { rejectHtml: true }
        );
        return { bytes, url: candidate.url, index: candidate.index };
      } catch (err) {
        lastErr = err;
        signal?.throwIfAborted();
        if (!isTransientError(err)) {
          permanentFailures.add(candidate.index);
          continue;
        }
        const advised = errorRetryAfterMs(err);
        if (advised !== null) {
          minRetryAfter =
            minRetryAfter === null ? advised : Math.min(minRetryAfter, advised);
        }
      }
    }
    if (permanentFailures.size >= ordered.length || round >= delays.length)
      throw lastErr;
    await sleep(retryDelay(minRetryAfter, delays[round]), signal);
  }
}

/**
 * Run an async operation, retrying transient failures with the given delays.
 * Non-transient errors are rethrown immediately. Used for gallery resolution
 * and anywhere a single request can hit a CDN blip.
 */
export async function retryTransient<T>(
  fn: () => Promise<T>,
  delays: number[],
  signal?: AbortSignal
): Promise<T> {
  for (let i = 0; ; i++) {
    signal?.throwIfAborted();
    try {
      return await fn();
    } catch (err) {
      signal?.throwIfAborted();
      if (!isTransientError(err) || i >= delays.length) throw err;
      await sleep(retryDelay(errorRetryAfterMs(err), delays[i]), signal);
    }
  }
}

function hasUrl(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Build the ordered list of candidate URLs for a page, re-resolving them against
 * the provider's *current* CDN routing state when it supports a live resolver
 * (Hitomi/nHentai). Providers without one fall back to the static URL captured at
 * resolve time. `forceRefresh` asks the provider to re-fetch its routing table
 * first — used after a failure that may be caused by a rotated/stale base path.
 */
export async function resolvePageCandidates(
  gallery: DoujinGallery,
  i: number,
  forceRefresh = false,
  signal?: AbortSignal
): Promise<string[]> {
  signal?.throwIfAborted();
  if (gallery.resolvePageUrl) {
    try {
      const urls = (
        await gallery.resolvePageUrl(i, { forceRefresh, signal })
      ).filter(hasUrl);
      if (urls.length) return [...new Set(urls)];
    } catch (error) {
      if (signal?.aborted) throw error;
      /* fall through to the static URLs */
    }
  }
  const primary = gallery.pages[i];
  const fallback = gallery.pageFallbacks?.[i];
  return [primary, fallback].filter(hasUrl);
}

/** Classify external errors once for persisted state and client guidance. */
export function classifyDownloadError(error: unknown): DownloadErrorCode {
  if (error instanceof EhentaiUpstreamError) {
    if (error.kind === "quota") return "quota";
    if (error.kind === "denied") return "access-denied";
    if (error.kind === "rate-limited" || error.kind === "banned")
      return "rate-limit";
    if (error.kind === "timeout") return "network";
    if (error.kind === "unavailable") {
      if (error.status !== null && error.status >= 500 && error.status < 600)
        return "upstream";
      if (error.status === 404 || error.status === 410)
        return "download-failed";
      return "network";
    }
    return "download-failed";
  }
  const message = errMsg(error);
  if (/ENOSPC|EDQUOT|no space left|disk full/i.test(message))
    return "disk-full";
  if (/EACCES|EPERM|permission denied|read.only|EROFS/i.test(message))
    return "permissions";
  if (/download directory|output folder|ENOENT/i.test(message))
    return "output-missing";
  return (
    downloadSourceError(
      message,
      error instanceof HttpStatusError ? error.status : undefined
    ) ?? (isTransientError(error) ? "network" : "download-failed")
  );
}
