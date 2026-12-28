import { Skeleton } from "../../components/ui";
import { GALLERY_GRID } from "./galleryGrid";

/** One placeholder card, sized like a gallery card in the results grid. */
export function GallerySkeletonCard() {
  return (
    <div
      aria-hidden="true"
      className="overflow-hidden rounded-xl border border-border bg-surface"
    >
      <div className="grid grid-cols-[5rem_minmax(0,1fr)] min-[420px]:block">
        <Skeleton className="aspect-[3/4] w-full rounded-none" />
        <div className="flex flex-col gap-2 p-3">
          <Skeleton className="h-4 w-4/5" />
          <Skeleton className="h-3 w-1/2" />
        </div>
      </div>
      <div className="flex items-center justify-between gap-2 p-3">
        <Skeleton className="h-5 w-20 rounded-full" />
        <Skeleton className="h-11 w-24 rounded-md" />
      </div>
    </div>
  );
}

/** Placeholder grid shared by every Discover results view, so loading looks the same everywhere. */
export function GallerySkeletonGrid({
  label,
  count = 12,
}: {
  label: string;
  count?: number;
}) {
  return (
    <div role="status" aria-label={label} className={GALLERY_GRID}>
      {Array.from({ length: count }, (_, i) => (
        <GallerySkeletonCard key={i} />
      ))}
    </div>
  );
}
