import type {
  JobCommand,
  JobContext,
  JobPayload,
} from "../../contracts/jobs.js";
import type { Context } from "hono";
import type { KavitaClient } from "../../kavita/client.js";
import { connectedClient } from "../../services/kavitaClient.js";
import { jobQueue } from "../../jobs/queue.js";
import { mapLimit } from "../../lib/http.js";
import { etagMatches, toUint8Array } from "../../lib/httpCompress.js";
import { errMsg } from "../../lib/errors.js";

/** Capture live target identities before execution; outages must not block enqueue. */
export async function resolveJobContext(
  payload: JobPayload,
  client = connectedClient()
): Promise<JobContext | undefined> {
  const context = jobQueue.contextForPayload(payload);
  if (!context) return context;
  const pendingIds = new Set(context.series.map((target) => target.id));
  payload.contextPendingSeriesIds = [...pendingIds];
  if (!client) return context;
  const libraryIds = new Set<number>();
  let resolvedCount = 0;
  const [libraries] = await Promise.all([
    client.getLibraries().catch(() => []),
    mapLimit(context.series, 3, async (target) => {
      try {
        const series = await client.getSeriesById(target.id);
        target.name = series.name;
        libraryIds.add(series.libraryId);
        resolvedCount++;
        pendingIds.delete(target.id);
      } catch {
        // Keep a locally known name, or the explicit Series #id placeholder.
      }
    }),
  ]);
  if (
    context.libraryId === undefined &&
    libraryIds.size === 1 &&
    resolvedCount === context.series.length
  ) {
    context.libraryId = [...libraryIds][0];
  }
  const library = libraries.find((entry) => entry.id === context.libraryId);
  if (library) context.libraryName = library.name;
  payload.contextPendingSeriesIds = [...pendingIds];
  return context;
}

/** Queue a Task that names the series and library it will change. */
export async function enqueueWithContext(
  command: JobCommand,
  client?: KavitaClient
): Promise<number> {
  const payload: JobPayload = command.payload;
  payload.context = await resolveJobContext(payload, client);
  return jobQueue.enqueue(command.type, payload);
}

/**
 * Parse an integer route parameter. Returns null for non-integers so callers
 * can answer 400 — a NaN id would otherwise bind as NULL against NOT NULL
 * primary keys and surface as an unhandled 500.
 */
export function intParam(raw: string | undefined): number | null {
  if (!raw || !/^-?\d+$/.test(raw)) return null;
  const n = Number(raw);
  return Number.isSafeInteger(n) ? n : null;
}

/** Parse a positive integer route or query parameter, or null. */
export function positiveIdParam(raw: string | undefined): number | null {
  const n = intParam(raw);
  return n !== null && n > 0 ? n : null;
}

/** The configured Kavita client, or a 503 reply when none is connected. */
export function requireKavita(c: Context): KavitaClient | Response {
  return connectedClient() ?? c.json({ error: "Kavita not configured" }, 503);
}

/** Parse integer `offset` (>= 0) and `limit` (1..maxLimit) query parameters, or null. */
export function parsePageQuery(
  c: Context,
  options: { defaultLimit: number; maxLimit: number }
): { offset: number; limit: number } | null {
  const offset = Number(c.req.query("offset") ?? 0);
  const limit = Number(c.req.query("limit") ?? options.defaultLimit);
  if (
    !Number.isSafeInteger(offset) ||
    offset < 0 ||
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > options.maxLimit
  )
    return null;
  return { offset, limit };
}

/** Response headers for cached binary media/page replies. */
export function binaryEtagHeaders(
  etag: string,
  cacheControl: string,
  sandbox = false
): Record<string, string> {
  return {
    "Cache-Control": cacheControl,
    ETag: etag,
    "X-Content-Type-Options": "nosniff",
    ...(sandbox
      ? { "Content-Security-Policy": "default-src 'none'; sandbox" }
      : {}),
  };
}

/** 304 Not Modified reply for a binary ETag check. */
export function binaryNotModified(
  etag: string,
  cacheControl: string,
  sandbox = false
): Response {
  return new Response(null, {
    status: 304,
    headers: binaryEtagHeaders(etag, cacheControl, sandbox),
  });
}

/** Answer 304 when `If-None-Match` matches `etag`, otherwise serve `data` with cache headers. */
export function serveBinaryWithEtag(
  c: Context,
  options: {
    data: Buffer;
    contentType: string;
    etag: string;
    cacheControl: string;
    sandbox?: boolean;
  }
): Response {
  const headers = binaryEtagHeaders(
    options.etag,
    options.cacheControl,
    options.sandbox
  );
  if (etagMatches(c.req.header("If-None-Match"), options.etag))
    return new Response(null, { status: 304, headers });
  return new Response(toUint8Array(options.data), {
    headers: { ...headers, "Content-Type": options.contentType },
  });
}

/** Stable until a successful sync, so browsers then decode the new cover. */
export function kavitaCoverUrl(
  seriesId: number,
  coverImage: string,
  lastSyncedAt?: string | null
): string {
  return `/api/kavita/series/${seriesId}/cover?v=${encodeURIComponent(lastSyncedAt ?? coverImage)}`;
}

/** Log a failed Kavita, provider or library request and answer 502. A caller that left is not a failure. */
export function upstreamFailure(c: Context, error: unknown) {
  if (!c.req.raw.signal.aborted)
    console.error(`[h-tosho] ${c.req.method} ${c.req.path} failed:`, error);
  return c.json({ error: errMsg(error) }, 502);
}
