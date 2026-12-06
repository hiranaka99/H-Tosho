import { Skeleton } from "../../components/ui";

/**
 * Shown while the Download Manager chunk loads: the filter row and a few queue
 * rows, sized like the Downloads tab so nothing jumps when it arrives.
 */
export function DownloadsSkeleton() {
  return (
    <div
      role="status"
      aria-label="Loading downloads"
      className="flex min-w-0 flex-col gap-6"
    >
      <div
        aria-hidden="true"
        className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2"
      >
        <Skeleton className="h-4 w-10" />
        <Skeleton className="h-9 w-72 max-w-full rounded-lg" />
      </div>
      <div aria-hidden="true" className="flex flex-col gap-2">
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-20 w-full" />
        <Skeleton className="h-20 w-full" />
      </div>
      <span className="sr-only">Loading downloads…</span>
    </div>
  );
}
