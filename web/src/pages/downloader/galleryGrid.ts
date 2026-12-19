import type { DoujinSearchResult } from "../../lib/api/doujin";
import type { GallerySelectionActions } from "../../components/GallerySelectionBar";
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
