import { Hono } from "hono";
import { parseEhentaiGalleryUrl } from "../contracts/doujinProviders/ehentai.js";
import { ehentaiPreviewRef } from "../downloader/ehentai.js";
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

function decodeUrlParam(value: string | undefined): string | null {
  return Buffer.from(value ?? "", "base64url").toString("utf8") || null;
}

export function mediaRouter(): Hono {
  const r = new Hono();

  r.get("/media", async (c) => {
    let target = decodeUrlParam(c.req.query("u"));
    if (!target) return c.json({ error: "Invalid media URL" }, 400);
    const page = c.req.query("page");
    if (!doujinFeaturesOn() && (page !== undefined || isDoujinMedia(target)))
      return c.json({ error: DOUJIN_FEATURES_OFF }, 403);
    if (page !== undefined) {
      const gallery = parseEhentaiGalleryUrl(target);
      if (!gallery || !/^[1-9]\d{0,5}$/.test(page))
        return c.json({ error: "Invalid gallery page" }, 400);
      try {
        target = await ehentaiPreviewRef(
          gallery.url,
          Number(page),
          c.req.raw.signal
        );
      } catch {
        return c.json({ error: "Could not resolve gallery page" }, 502);
      }
    }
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

/** Only later sheets need a gallery lookup. The first can go straight to the viewer. */
export function rewritePaginatedPreview(
  url: string,
  count: number,
  firstPages: string[]
) {
  const gallery = mediaProxyUrl(url);
  return Array.from({ length: count }, (_, i) =>
    i < firstPages.length
      ? mediaProxyUrl(firstPages[i])
      : `${gallery}&page=${i + 1}`
  );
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

const MANGADEX_COVER_PREFIX = "https://uploads.mangadex.org/covers/";
const MANGADEX_THUMB_SUFFIX = /\.(?:256|512)\.jpg$/i;

/**
 * Rewrite MangaDex CDN cover URLs to route through the proxy, as the CDN's
 * lightweight thumbnail when a `size` is given (other URLs are untouched).
 */
export function rewriteMangaDexCoverUrl(
  url?: string | null,
  size?: "256" | "512"
): string | undefined {
  if (typeof url === "string" && url.startsWith(MANGADEX_COVER_PREFIX)) {
    return mediaProxyUrl(
      size && !MANGADEX_THUMB_SUFFIX.test(url) ? `${url}.${size}.jpg` : url
    );
  }
  return url ?? undefined;
}
