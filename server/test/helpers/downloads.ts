import type { DoujinGallery } from "../../src/downloader/types.js";

/** A Hitomi gallery with one page, for tests that only need something to download. */
export function onePageGallery(
  galleryId: string,
  overrides: Partial<DoujinGallery> = {}
): DoujinGallery {
  return {
    source: "hitomi",
    galleryId,
    title: `Gallery ${galleryId}`,
    tags: [],
    artists: [],
    pages: ["https://example.test/page.jpg"],
    ...overrides,
  };
}
