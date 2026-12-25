import type { DoujinSearchResult } from "../../lib/api/doujin";
import type { GallerySelectionActions } from "../../components/GallerySelectionBar";
import { PRIORITY_COVERS } from "./GalleryCard";
import type { DownloadSetup } from "./state";
import type { GalleryOwnership } from "./ownership";

/**
 * What a Discover tab needs to render its gallery cards and act on them. The
 * Discover page owns downloads, ownership and the shared selection; each tab
 * only lays its cards out.
 */
export interface GalleryGridProps {
  onOpen: (item: DoujinSearchResult) => void;
  onDownload: (item: DoujinSearchResult) => void;
  downloadStatus: DownloadSetup["status"];
  startingKeys: ReadonlySet<string>;
  ownershipFor: (item: DoujinSearchResult) => GalleryOwnership;
  selectMode: boolean;
  onToggleSelectMode: () => void;
  selectedKeys: ReadonlySet<string>;
  onToggleSelect: (item: DoujinSearchResult) => void;
  selectionActions: GallerySelectionActions;
  showSelection: boolean;
}

/** The results grid; the loading skeleton uses it too, so the two line up. */
export const GALLERY_GRID =
  "grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6";

/** The card props every tab takes straight from its grid. */
export function gridCardProps(
  grid: GalleryGridProps,
  item: DoujinSearchResult,
  index: number
) {
  const key = `${item.source}:${item.galleryId}`;
  return {
    item,
    priority: index < PRIORITY_COVERS,
    onOpen: grid.onOpen,
    starting: grid.startingKeys.has(key),
    onDownload: grid.onDownload,
    downloadSetup: grid.downloadStatus,
    ownership: grid.ownershipFor(item),
    selection: {
      mode: grid.selectMode ? ("select" as const) : ("browse" as const),
      selected: grid.selectedKeys.has(key),
      onToggle: grid.onToggleSelect,
    },
  };
}
