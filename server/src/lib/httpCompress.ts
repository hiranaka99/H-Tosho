import type { MiddlewareHandler } from "hono";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzip } from "node:zlib";

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const COMPRESS_THRESHOLD_BYTES = 1024;

const COMPRESSIBLE_CONTENT_TYPE =
  /^\s*(?:application\/(?:json|javascript|xml|x-javascript|xhtml\+xml)|text\/(?!event-stream\b)[^;\s]+|image\/svg\+xml|[^;\s]+\+(?:json|xml|text))(?:[;\s]|$)/i;

const NO_TRANSFORM_CACHE_CONTROL = /(?:^|,)\s*no-transform(?:\s*,|$)/i;

const processedResponses = new WeakSet<Response>();

export function toUint8Array(buf: Buffer): Uint8Array<ArrayBuffer> {
  if (buf.buffer instanceof ArrayBuffer) {
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  return Uint8Array.from(buf);
}

/** Whether an If-None-Match header names `tag` (weak and strong compare alike). */
export function etagMatches(header: string | undefined, tag: string): boolean {
  if (!header) return false;
  const bare = tag.replace(/^W\//, "");
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === "*" || value.replace(/^W\//, "") === bare;
  });
}

/** Preferred encoding the client accepts (q=0 excludes); null means identity. */
export function negotiateEncoding(
  header: string | undefined
): "br" | "gzip" | null {
  if (!header) return null;
  const accepted = new Map<string, number>();
  for (const part of header.split(",")) {
    const [rawName, ...params] = part.trim().toLowerCase().split(";");
    const name = rawName?.trim();
    if (!name) continue;
    let q = 1;
    for (const param of params) {
      const match = /^\s*q=([\d.]+)\s*$/.exec(param);
      if (match) {
        const parsed = Number(match[1]);
        q = Number.isFinite(parsed) ? parsed : 0;
        break;
      }
    }
    accepted.set(name, q);
  }
  const brWeight = accepted.get("br") ?? accepted.get("*") ?? 0;
  const gzipWeight = accepted.get("gzip") ?? accepted.get("*") ?? 0;
  if (brWeight <= 0 && gzipWeight <= 0) return null;
  if (brWeight >= gzipWeight && brWeight > 0) return "br";
  if (gzipWeight > 0) return "gzip";
  return null;
}

/** Responses below this size are sent uncompressed. */
export function worthCompressing(raw: Buffer): boolean {
  return raw.length >= COMPRESS_THRESHOLD_BYTES;
}

/** Brotli (quality 4, text mode) or gzip (level 6), as the middleware sends them. */
export function compressBody(
  raw: Buffer,
  encoding: "br" | "gzip"
): Promise<Buffer> {
  return encoding === "br"
    ? brotli(raw, {
        params: {
          [zlibConstants.BROTLI_PARAM_MODE]: zlibConstants.BROTLI_MODE_TEXT,
          [zlibConstants.BROTLI_PARAM_QUALITY]: 4,
          [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length,
        },
      })
    : gzipAsync(raw, { level: 6 });
}

function isBypassedResponse(res: Response): boolean {
  if (
    !res.body ||
    res.status < 200 ||
    res.status === 204 ||
    res.status === 205 ||
    res.status === 304
  ) {
    return true;
  }
  if (res.headers.has("Content-Encoding")) return true;
  const cacheControl = res.headers.get("Cache-Control");
  if (cacheControl && NO_TRANSFORM_CACHE_CONTROL.test(cacheControl)) {
    return true;
  }
  const contentType = res.headers.get("Content-Type");
  if (!contentType || !COMPRESSIBLE_CONTENT_TYPE.test(contentType)) {
    return true;
  }
  return false;
}

function ensureVaryAcceptEncoding(headers: Headers): void {
  const vary = headers.get("Vary");
  if (!vary) {
    headers.set("Vary", "Accept-Encoding");
    return;
  }
  const hasAcceptEncoding = vary
    .split(",")
    .some((token) => token.trim().toLowerCase() === "accept-encoding");
  if (!hasAcceptEncoding) headers.append("Vary", "Accept-Encoding");
}

export interface ApiCompressionOptions {
  /** Exact request paths that should skip compression buffering (e.g. SSE endpoints). */
  skipPaths?: readonly string[];
}

function replaceResponse(
  c: Parameters<MiddlewareHandler>[0],
  res: Response,
  headers: Headers,
  body: Buffer
): void {
  headers.set("Content-Length", String(body.length));
  const out = new Response(toUint8Array(body), {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
  processedResponses.add(out);
  c.res = undefined;
  c.res = out;
}

/**
 * Native Node `zlib` response compression middleware.
 * Bypasses SSE, `no-transform` streams, and non-compressible payloads;
 * leaves responses under 1 KiB uncompressed with exact `Content-Length`;
 * negotiates Brotli (quality 4, text mode) or gzip (level 6) above threshold.
 */
export function apiCompression(
  options: ApiCompressionOptions = {}
): MiddlewareHandler {
  const skipPaths = options.skipPaths ? new Set(options.skipPaths) : null;
  return async (c, next): Promise<void> => {
    if (skipPaths?.has(c.req.path)) {
      await next();
      return;
    }
    await next();
    const res = c.res;
    if (!res || processedResponses.has(res)) return;
    if (c.req.method === "HEAD" || isBypassedResponse(res)) {
      processedResponses.add(res);
      return;
    }

    const raw = Buffer.from(await res.arrayBuffer());
    const headers = new Headers(res.headers);
    if (!worthCompressing(raw)) {
      replaceResponse(c, res, headers, raw);
      return;
    }

    ensureVaryAcceptEncoding(headers);
    const encoding = negotiateEncoding(c.req.header("Accept-Encoding"));
    if (!encoding) {
      replaceResponse(c, res, headers, raw);
      return;
    }

    const compressed = await compressBody(raw, encoding);

    headers.set("Content-Encoding", encoding);
    const etag = headers.get("ETag");
    if (etag && !etag.startsWith("W/")) {
      headers.set("ETag", `W/${etag}`);
    }

    replaceResponse(c, res, headers, compressed);
  };
}
