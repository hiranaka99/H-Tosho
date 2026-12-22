import * as React from "react";
import { Download, Inbox, X } from "lucide-react";
import { PhaseIcon } from "../../lib/downloadPhase";
import type { DoujinSearchResult } from "../../lib/api/doujin";
import { useGalleryDownloadPhase } from "../../lib/DownloadsContext";
import { Button, ErrorState, Spinner } from "../../components/ui";
import { Cover } from "../../components/Cover";
import { OwnershipChip, SourceBadge } from "../downloader/GalleryCard";
import type { DownloadSetup } from "../downloader/state";
import {
  galleryActionLabel,
  type GalleryOwnership,
} from "../downloader/ownership";
import type { WatchedNewGallery } from "../../../../server/src/contracts/following";
import { formatFollowingMeta } from "./helpers";
import {
  LoadingRows,
  SectionHeading,
  SectionLink,
  TriageUndoBar,
  type RecentTriage,
} from "./parts";

export const dismissedFindsSummary = (
  latest: WatchedNewGallery,
  count: number
) => (count === 1 ? `Dismissed: ${latest.title}` : `Dismissed ${count} finds`);

interface FollowingRowProps {
  item: DoujinSearchResult;
  label?: string;
  ownership: GalleryOwnership["type"];
  starting: boolean;
  setupStatus: DownloadSetup["status"];
  priority?: boolean;
  onOpen: (item: DoujinSearchResult) => void;
  onDownload: (item: DoujinSearchResult) => void;
  onDismiss: (item: DoujinSearchResult) => void;
}

/** One Following find: the same download, ownership and dismiss decisions as a Discover card, in a list row. */
const FollowingRow = React.memo(function FollowingRow({
  item,
  label,
  ownership,
  starting,
  setupStatus,
  priority = false,
  onOpen,
  onDownload,
  onDismiss,
}: FollowingRowProps) {
  // The Download Phase only, so the row never re-renders on byte/speed ticks.
  const taskPhase = useGalleryDownloadPhase(item.source, item.galleryId);
  const underway = starting || !!taskPhase;
  const inLibrary = ownership === "in-library",
    owned = inLibrary || ownership === "downloaded",
    possible = ownership === "possible-duplicate";
  const actionLabel = galleryActionLabel({
    phase: taskPhase,
    starting,
    inLibrary,
    owned,
    possibleDuplicate: possible,
    needsFolder: setupStatus === "missing",
  });
  const metaText = formatFollowingMeta({
    artists: item.artists,
    pageCount: item.pageCount,
    label,
  });
  return (
    <li className="min-w-0 py-4">
      <div className="relative flex min-w-0 items-start gap-3">
        <div
          aria-hidden="true"
          className="h-20 w-14 shrink-0 overflow-hidden rounded-md"
        >
          <Cover
            url={item.coverUrl}
            title={item.title}
            priority={priority}
            className="h-full w-full"
          />
        </div>
        <div className="min-w-0 flex-1">
          <h3>
            <button
              type="button"
              onClick={() => onOpen(item)}
              className="ui-title-trigger break-words text-left text-sm font-medium underline-offset-4 hover:text-primary hover:underline"
            >
              {item.title}
            </button>
          </h3>
          <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted">
            <SourceBadge source={item.source} />
            {metaText && <span className="text-pretty">{metaText}</span>}
          </div>
          {ownership !== "available" && (
            <div className="mt-2">
              <OwnershipChip
                type={ownership}
                showHelp={
                  ownership === "better-edition" ||
                  ownership === "possible-duplicate"
                }
              />
            </div>
          )}
          <div className="relative z-10 mt-2.5 flex flex-wrap items-center gap-2">
            {/* Owned finds already carry their ownership chip; a faded disabled button would only repeat it. */}
            {(!owned || underway) && (
              <Button
                size="sm"
                variant="outline"
                disabled={
                  underway ||
                  setupStatus === "loading" ||
                  setupStatus === "error"
                }
                onClick={() => onDownload(item)}
                aria-label={`${actionLabel}: ${item.title}`}
              >
                {taskPhase ? (
                  <PhaseIcon
                    phase={taskPhase}
                    toned={false}
                    className="h-3.5 w-3.5"
                  />
                ) : underway ? (
                  <Spinner />
                ) : (
                  <Download aria-hidden="true" className="h-3.5 w-3.5" />
                )}
                {actionLabel}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              onClick={() => onDismiss(item)}
              aria-label={`Dismiss ${item.title}`}
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
              Dismiss
            </Button>
          </div>
        </div>
      </div>
    </li>
  );
});

interface FollowingSectionProps {
  items: readonly DoujinSearchResult[];
  /** The watch label each find came from, by position. */
  labels: readonly (string | undefined)[];
  inboxCount: number | undefined;
  loading: boolean;
  error: Error | null;
  onRetry: () => void;
  ownershipFor: (key: string) => GalleryOwnership["type"];
  pendingKeys: ReadonlySet<string>;
  setupStatus: DownloadSetup["status"];
  onOpen: (item: DoujinSearchResult) => void;
  onDownload: (item: DoujinSearchResult) => void;
  onDismiss: (items: readonly DoujinSearchResult[]) => void;
  dismissed: RecentTriage<WatchedNewGallery>;
}

/** The newest unreviewed finds from followed searches. */
export const FollowingSection = React.memo(function FollowingSection({
  items,
  labels,
  inboxCount,
  loading,
  error,
  onRetry,
  ownershipFor,
  pendingKeys,
  setupStatus,
  onOpen,
  onDownload,
  onDismiss,
  dismissed,
}: FollowingSectionProps) {
  const total = inboxCount ?? items.length;
  const dismissOne = React.useCallback(
    (item: DoujinSearchResult) => onDismiss([item]),
    [onDismiss]
  );
  return (
    <section
      aria-labelledby="home-inbox"
      className="min-w-0 rounded-xl border border-border bg-surface p-4 sm:p-5"
    >
      <SectionHeading
        id="home-inbox"
        title="New in Following"
        count={inboxCount}
        countLabel="unreviewed"
        description="New finds from searches you follow. Dismissed finds stay in All finds."
      >
        <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
          {items.length > 1 && (
            <Button
              size="sm"
              variant="ghost"
              className="-ml-2.5 sm:ml-0"
              onClick={() => onDismiss(items)}
            >
              <X aria-hidden="true" className="h-3.5 w-3.5" />
              {total > items.length
                ? `Dismiss these ${items.length}`
                : "Dismiss all"}
            </Button>
          )}
          <SectionLink to="/downloader?tab=watched">Open Following</SectionLink>
        </div>
      </SectionHeading>
      <TriageUndoBar triage={dismissed} label={dismissedFindsSummary} />
      {loading ? (
        <LoadingRows />
      ) : error ? (
        <ErrorState
          title="Could not load new finds"
          description={error.message}
          onRetry={onRetry}
        />
      ) : !items.length ? (
        <p className="mt-4 flex items-start gap-2 text-sm text-muted">
          <Inbox aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />
          Nothing new from the searches you follow. Results appear here when
          they turn up.
        </p>
      ) : (
        <>
          <ul className="mt-4 divide-y divide-border">
            {items.map((item, index) => {
              const key = `${item.source}:${item.galleryId}`;
              return (
                <FollowingRow
                  key={key}
                  item={item}
                  label={labels[index]}
                  ownership={ownershipFor(key)}
                  starting={pendingKeys.has(key)}
                  setupStatus={setupStatus}
                  // Only the first row is above the fold on every layout.
                  priority={index === 0}
                  onOpen={onOpen}
                  onDownload={onDownload}
                  onDismiss={dismissOne}
                />
              );
            })}
          </ul>
          {total > items.length && (
            <p className="mt-3 text-xs text-muted">
              Showing {items.length} of {total}. The rest are waiting in
              Following.
            </p>
          )}
        </>
      )}
    </section>
  );
});
