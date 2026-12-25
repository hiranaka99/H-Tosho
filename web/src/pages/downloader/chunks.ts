import { preloadChunk, scheduleIdlePreload } from "../../lib/chunkPreload";
import { memoImport } from "../../lib/memoImport";

/**
 * Discover's heavier lazy chunks. `React.lazy` and the intent preloads share
 * these loaders, so hovering a card and then opening it costs one request.
 */
export const loadGalleryDetailModal = memoImport(
  () => import("./GalleryDetailModal")
);
export const loadDownloadManager = memoImport(
  () => import("./DownloadManager")
);

/** Warm Gallery Detail when a gallery card is hovered or focused. */
export function preloadGalleryDetailModal(): void {
  preloadChunk(loadGalleryDetailModal);
}

/** Warm the Download Manager when the Downloads tab is hovered or focused. */
export function preloadDownloadManager(): void {
  preloadChunk(loadDownloadManager);
}

/** Once Discover has settled, warm both chunks in idle time (skipped on Data Saver or 2G). */
export function scheduleIdleDiscoverPreload(): () => void {
  return scheduleIdlePreload([loadGalleryDetailModal, loadDownloadManager]);
}
