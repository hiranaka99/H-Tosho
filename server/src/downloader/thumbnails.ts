import { createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { trackTopic } from "../db/revisions.js";
import { fetchCover, safeMediaType } from "./coverFetch.js";

/**
 * Download history thumbnails: the Doujin Provider's own cover image for a
 * completed download, saved so history rows cost kilobytes instead of the
 * archive's full-resolution first page. Rows cascade-delete with their
 * download row, so every removal path cleans them up.
 */

/** Larger images are not kept: a thumbnail that big saves nothing over the first page. */
export const MAX_THUMBNAIL_BYTES = 1024 * 1024;
const THUMBNAIL_TIMEOUT_MS = 30_000;

const THUMBNAIL_ETAG_CACHE_MAX = 4096;
const thumbnailEtags = new Map<number, string>();
let thumbnailDb: ReturnType<typeof getDb> | undefined;
trackTopic(
  "module:download_thumbnails",
  (
    [
      { event: "INSERT", rowId: "NEW.download_id" },
      { event: "UPDATE", rowId: "NEW.download_id" },
      {
        event: "UPDATE",
        rowId: "OLD.download_id",
        when: "OLD.download_id != NEW.download_id",
      },
      { event: "DELETE", rowId: "OLD.download_id" },
    ] as const
  ).map((trigger) => ({ ...trigger, table: "download_thumbnails" })),
  (id) => thumbnailEtags.delete(id)
);

export const coverTag = (input: string | Buffer) =>
  `"${createHash("sha1").update(input).digest("base64url")}"`;

/** A warm validator needs neither the image bytes nor a new hash. */
export function getDownloadThumbnailEtag(
  downloadId: number
): string | undefined {
  const db = getDb();
  if (db !== thumbnailDb) {
    // The row triggers only observe writes on the open connection.
    thumbnailEtags.clear();
    thumbnailDb = db;
  }
  return thumbnailEtags.get(downloadId);
}

/**
 * Whether a completed download without a stored thumbnail may still get one:
 * the fetch starts at completion and gives up after its timeout, so only a
 * download that finished within that window (with margin) is still waiting.
 */
export function thumbnailMayStillArrive(
  finishedAt: string | null,
  now = Date.now()
): boolean {
  if (!finishedAt) return false;
  const finished = Date.parse(finishedAt);
  return Number.isFinite(finished) && now - finished < THUMBNAIL_TIMEOUT_MS * 2;
}

/**
 * Fetch and store a completed download's cover thumbnail. Best-effort: it
 * never throws, and a failed, slow, oversized or non-raster cover simply
 * stores nothing (the cover endpoint then falls back to the first page).
 */
export async function saveDownloadThumbnail(
  downloadId: number,
  coverUrl: string | undefined
): Promise<void> {
  if (!coverUrl) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    const cover = await Promise.race([
      fetchCover(coverUrl),
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), THUMBNAIL_TIMEOUT_MS);
        timer.unref();
      }),
    ]);
    if (!cover?.ok || cover.bytes.length > MAX_THUMBNAIL_BYTES) return;
    const contentType = safeMediaType(cover.type, cover.bytes);
    if (!contentType) return;
    // The download may have been removed meanwhile: the foreign key then
    // rejects the insert, which is the intended outcome.
    getDb()
      .insert(schema.downloadThumbnails)
      .values({ downloadId, contentType, data: cover.bytes })
      .onConflictDoUpdate({
        target: schema.downloadThumbnails.downloadId,
        set: { contentType, data: cover.bytes },
      })
      .run();
  } catch {
    /* a thumbnail never affects its download */
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The stored thumbnail of a download, if one was saved. */
export function getDownloadThumbnail(
  downloadId: number
): { contentType: string; data: Buffer; etag: string } | null {
  const row = getDb()
    .select({
      contentType: schema.downloadThumbnails.contentType,
      data: schema.downloadThumbnails.data,
    })
    .from(schema.downloadThumbnails)
    .where(eq(schema.downloadThumbnails.downloadId, downloadId))
    .get();
  if (!row) return null;
  const cachedTag = getDownloadThumbnailEtag(downloadId);
  if (cachedTag) return { ...row, etag: cachedTag };

  const etag = coverTag(row.data);
  thumbnailEtags.set(downloadId, etag);
  if (thumbnailEtags.size > THUMBNAIL_ETAG_CACHE_MAX) {
    const oldest = thumbnailEtags.keys().next();
    if (!oldest.done) thumbnailEtags.delete(oldest.value);
  }
  return { ...row, etag };
}
