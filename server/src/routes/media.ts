import { Hono } from "hono";
import { createHash } from "node:crypto";
import { mediaProxyUrl } from "../downloader/publicCovers.js";
import { fetchCover } from "../downloader/coverFetch.js";

/**
 * Media proxy for CDN cover images that browsers cannot load directly (see
 * `downloader/coverFetch.ts` for the hosts, Referers and fetch rules).
 *
 * The target URL is passed base64url-encoded as `?u=` so arbitrary CDN paths
 * (which include slashes) survive query-string encoding without ambiguity:
 *   GET /media?u=<base64url(https://a2.gold-usergeneratedcontent.net/...avif)>
 */

/** Decode a base64url query value back to a string. */
function decodeUrlParam(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const b64 = value.replace(/-/g, "+").replace(/_/g, "/");
    return Buffer.from(b64, "base64").toString("utf8") || null;
  } catch {
    return null;
  }
}

/** Weak validators per served buffer (L1 hits return the same Buffer object). */
const etags = new WeakMap<Buffer, string>();

function weakEtag(buf: Buffer): string {
  let tag = etags.get(buf);
  if (!tag) {
    tag = `W/"${buf.length.toString(36)}-${createHash("sha1").update(buf).digest("base64url").slice(0, 22)}"`;
    etags.set(buf, tag);
  }
  return tag;
}

/** If-None-Match comparison (weak, per RFC 9110 §13.1.2). */
function etagMatches(header: string | undefined, tag: string): boolean {
  if (!header) return false;
  const bare = tag.replace(/^W\//, "");
  return header.split(",").some((candidate) => {
    const value = candidate.trim();
    return value === "*" || value.replace(/^W\//, "") === bare;
  });
}

export function mediaRouter(): Hono {
  const r = new Hono();

  r.get("/media", async (c) => {
    const target = decodeUrlParam(c.req.query("u"));
    if (!target) return c.json({ error: "Invalid media URL" }, 400);
    const result = await fetchCover(target);
    if (!result.ok)
      return c.json(
        { error: result.error },
        result.reason === "not-allowed" ? 400 : 502
      );
    const etag = weakEtag(result.bytes);
    const headers = {
      "Cache-Control": "private, max-age=86400",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    };
    if (etagMatches(c.req.header("if-none-match"), etag))
      return c.body(null, 304, headers);
    const buffer = result.bytes.buffer;
    const bytes =
      buffer instanceof ArrayBuffer
        ? new Uint8Array(
            buffer,
            result.bytes.byteOffset,
            result.bytes.byteLength
          )
        : Uint8Array.from(result.bytes);
    return c.body(bytes, 200, { "Content-Type": result.type, ...headers });
  });

  return r;
}

/** Convert provider-resolved pages into authenticated same-origin preview URLs. */
export function rewriteDoujinPages(
  pages: string[],
  fallbacks?: (string | null)[]
): { previewPages: string[]; previewFallbacks: (string | null)[] } {
  return {
    previewPages: pages.map(mediaProxyUrl),
    previewFallbacks: pages.map((_, index) => {
      const fallback = fallbacks?.[index];
      return fallback ? mediaProxyUrl(fallback) : null;
    }),
  };
}

export type MangaDexCoverSize = "256" | "512";

const MANGADEX_COVER_PREFIX = "https://uploads.mangadex.org/covers/";
const MANGADEX_THUMB_SUFFIX = /\.(?:256|512)\.jpg$/i;

/** Rewrite a MangaDex CDN cover URL to a lightweight CDN thumbnail variant (`.256.jpg` or `.512.jpg`). */
export function mangaDexThumbnailUrl(
  url: string,
  size: MangaDexCoverSize
): string {
  if (!url.startsWith(MANGADEX_COVER_PREFIX)) return url;
  if (MANGADEX_THUMB_SUFFIX.test(url)) return url;
  return `${url}.${size}.jpg`;
}

/** Rewrite MangaDex CDN cover URLs to route through the proxy (other URLs are untouched). */
export function rewriteMangaDexCoverUrl(
  url?: string | null,
  size?: MangaDexCoverSize
): string | undefined {
  if (typeof url === "string" && url.startsWith(MANGADEX_COVER_PREFIX)) {
    const target = size ? mangaDexThumbnailUrl(url, size) : url;
    return mediaProxyUrl(target);
  }
  return url ?? undefined;
}
