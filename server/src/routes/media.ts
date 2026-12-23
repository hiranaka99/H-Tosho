import { Hono } from "hono";
import { etagMatches, toUint8Array } from "../lib/httpCompress.js";
import { mediaProxyUrl } from "../downloader/publicCovers.js";
import { doujinFeaturesOn, DOUJIN_FEATURES_OFF } from "../services/settings.js";
import { fetchCover, isDoujinMedia } from "../downloader/coverFetch.js";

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

export function mediaRouter(): Hono {
  const r = new Hono();

  r.get("/media", async (c) => {
    const target = decodeUrlParam(c.req.query("u"));
    if (!target) return c.json({ error: "Invalid media URL" }, 400);
    if (!doujinFeaturesOn() && isDoujinMedia(target))
      return c.json({ error: DOUJIN_FEATURES_OFF }, 403);
    const result = await fetchCover(target, c.req.raw.signal);
    if (!result.ok)
      return c.json(
        { error: result.error },
        result.reason === "not-allowed" ? 400 : 502
      );
    const { etag } = result;
    const headers = {
      "Cache-Control": "private, max-age=86400",
      ETag: etag,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    };
    if (etagMatches(c.req.header("if-none-match"), etag))
      return c.body(null, 304, headers);
    return c.body(toUint8Array(result.bytes), 200, {
      "Content-Type": result.type,
      ...headers,
    });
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
