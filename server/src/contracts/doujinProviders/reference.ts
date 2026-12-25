/** Helpers shared by descriptors. Pure: string and URL handling only. */

import type { DoujinSource } from "../doujin.js";
import type { GalleryReference } from "./types.js";

/** Upper bound on a reference's length; longer input is never a gallery. */
const MAX_REFERENCE_LENGTH = 1024;

/** Trimmed input string, or null when it cannot be a reference at all. */
export function referenceText(input: unknown): string | null {
  if (typeof input !== "string" || input.length > MAX_REFERENCE_LENGTH)
    return null;
  const value = input.trim();
  return value || null;
}

/** A requested search language in lowercase, or the fallback when none is given. */
export function searchLanguage(
  language: string | null | undefined,
  fallback: string
): string {
  return language?.trim().toLowerCase() || fallback;
}

/** The terms of a search query, split on the spaces outside its quotes. */
export function queryTerms(query: string): string[] {
  return query.match(/(?:[^\s"\\]|\\.|"(?:[^"\\]|\\.)*")+/g) ?? [];
}

/** Parse an absolute http(s) URL, or null. */
export function webUrl(value: string): URL | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  return url.protocol === "https:" || url.protocol === "http:" ? url : null;
}

/**
 * The canonical key for a gallery: `<source>:<galleryId>`. The source is a
 * Doujin Provider's, or the name an Owned Copy is kept under when it is an
 * archive (`library:<path>`).
 */
export function galleryKey(source: string, galleryId: string): string {
  return `${source}:${galleryId}`;
}

/** `galleryKey` of anything that names its gallery. */
export const keyOf = (item: { source: string; galleryId: string }): string =>
  galleryKey(item.source, item.galleryId);

export function reference(
  source: DoujinSource,
  galleryId: string,
  extra: Pick<GalleryReference, "site" | "url"> = {}
): GalleryReference {
  return { source, galleryId, key: galleryKey(source, galleryId), ...extra };
}
