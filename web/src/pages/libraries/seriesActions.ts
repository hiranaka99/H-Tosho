import type { SeriesRow } from "../../lib/api/libraries";
import {
  DOUJIN_SOURCES,
  type DoujinSource,
} from "../../../../server/src/contracts/doujin";
import { sourceDisplayName } from "../../lib/utils";
import {
  Eye,
  Sparkles,
  FileText,
  Unlink,
  FileX,
  Trash2,
  type LucideIcon,
} from "lucide-react";
const artistIcons: Record<DoujinSource, string> = {
  hitomi: "hitomi.png",
  nhentai: "nhentai.png",
  ehentai: "ehentai.svg",
};
type Act = (row: SeriesRow) => void;
export interface SeriesCommands {
  preview: Act;
  edit: Act;
  unmatch: Act;
  deleteArchive: Act;
  deleteFiles: Act;
  findBetter: Act;
  artist: (row: SeriesRow, source: DoujinSource) => void;
}
interface Action {
  label: string;
  icon: LucideIcon | string;
  separator?: boolean;
  heading?: string;
  danger?: boolean;
  disabled?: boolean;
  run: () => void;
  prefetch?: () => void;
}
export function seriesActions(
  row: SeriesRow,
  galleries: boolean,
  deleteDisabled: boolean,
  commands: SeriesCommands,
  prefetch: () => void
) {
  const items: Action[] = [
    {
      label: "Preview pages",
      icon: Eye,
      run: () => commands.preview(row),
      prefetch,
    },
  ];
  if (galleries) {
    if (row.artists.length)
      DOUJIN_SOURCES.forEach((source, index) =>
        items.push({
          label: sourceDisplayName(source),
          icon: artistIcons[source],
          separator: index === 0,
          heading: index === 0 ? "More by this artist" : undefined,
          run: () => commands.artist(row, source),
        })
      );
    items.push({
      label: "Find better editions",
      icon: Sparkles,
      separator: !row.artists.length,
      run: () => commands.findBetter(row),
    });
  }
  items.push({
    label: "Edit ComicInfo.xml",
    icon: FileText,
    separator: true,
    run: () => commands.edit(row),
  });
  if (row.providerId)
    items.push({
      label: "Unmatch series",
      icon: Unlink,
      run: () => commands.unmatch(row),
    });
  items.push(
    {
      label: "Delete one file",
      icon: FileX,
      danger: true,
      disabled: deleteDisabled,
      separator: true,
      run: () => commands.deleteArchive(row),
    },
    {
      label: "Delete files",
      icon: Trash2,
      danger: true,
      disabled: deleteDisabled,
      run: () => commands.deleteFiles(row),
    }
  );
  return items;
}
