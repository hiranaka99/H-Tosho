import * as React from "react";
import { RefreshCw, Sparkles } from "lucide-react";
import type { DoujinSearchResult } from "../../lib/api/doujin";
import { cn } from "../../lib/utils";
import { Button, EmptyState, ErrorState, Skeleton } from "../../components/ui";
import { GalleryCard, PRIORITY_COVERS } from "../downloader/GalleryCard";
import type { DownloadSetup } from "../downloader/state";
import type { GalleryOwnership } from "../downloader/ownership";
import {
  PrefetchLink,
  SectionHeading,
  SectionLink,
  SessionUndoBar,
} from "./parts";

interface RecommendationsSectionProps {
  popular: boolean;
  items: readonly (DoujinSearchResult & { reasons?: string[] })[];
  loading: boolean;
  /** Nothing to show yet: the first load is still running. */
  empty: boolean;
  failed: boolean;
  errorMessage: string | undefined;
  onRetry: () => void;
  refreshing: boolean;
  onRefresh: () => void;
  /** Recommendations lead the page: their first covers load first. */
  first: boolean;
  dismissed: readonly DoujinSearchResult[];
  undoHidden: boolean;
  onUndo: (item: DoujinSearchResult) => void;
  onHideUndo: () => void;
  /** Galleries (`source:galleryId`) with a feedback request in flight. */
  feedbackPendingKeys: ReadonlySet<string>;
  onFeedback: (item: DoujinSearchResult) => void;
  ownershipFor: (key: string) => GalleryOwnership["type"];
  pendingKeys: ReadonlySet<string>;
  setupStatus: DownloadSetup["status"];
  onOpen: (item: DoujinSearchResult) => void;
  onDownload: (item: DoujinSearchResult) => void;
}

/** Daily picks, shared with Discover's For you tab. */
export const RecommendationsSection = React.memo(
  function RecommendationsSection({
    popular,
    items,
    loading,
    empty,
    failed,
    errorMessage,
    onRetry,
    refreshing,
    onRefresh,
    first,
    dismissed,
    undoHidden,
    onUndo,
    onHideUndo,
    feedbackPendingKeys,
    onFeedback,
    ownershipFor,
    pendingKeys,
    setupStatus,
    onOpen,
    onDownload,
  }: RecommendationsSectionProps) {
    const latestDismissed = dismissed.at(-1);
    // A refresh replaces every pick, so it holds every card's actions.
    const busy = refreshing || loading;
    return (
      <section
        aria-labelledby="home-recommendations"
        className="min-w-0 space-y-4"
      >
        <SectionHeading
          id="home-recommendations"
          title="Recommended galleries"
          inline
          description={
            popular
              ? "Popular picks to get you started. Your library and feedback shape future recommendations."
              : "Daily picks from your library and preferences."
          }
        >
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
            <Button
              variant="outline"
              size="sm"
              disabled={refreshing || loading}
              onClick={onRefresh}
            >
              <RefreshCw
                aria-hidden="true"
                className={cn("h-3.5 w-3.5", refreshing && "animate-spin")}
              />
              {refreshing ? "Refreshing…" : "Refresh picks"}
            </Button>
            <SectionLink to="/downloader?tab=recommend">
              View all picks
            </SectionLink>
          </div>
        </SectionHeading>
        {latestDismissed && !undoHidden && (
          <SessionUndoBar
            summary={`Hidden from picks: ${latestDismissed.title}${dismissed.length > 1 ? ` (+${dismissed.length - 1} more)` : ""}`}
            pending={
              refreshing ||
              feedbackPendingKeys.has(
                `${latestDismissed.source}:${latestDismissed.galleryId}`
              )
            }
            onUndo={() => onUndo(latestDismissed)}
            onDismiss={onHideUndo}
          />
        )}
        {loading && empty ? (
          <div
            role="status"
            aria-label="Loading recommendations"
            className="flex gap-3 overflow-hidden xl:grid xl:grid-cols-6"
          >
            {[0, 1, 2, 3, 4, 5].map((i) => (
              <Skeleton
                key={i}
                className="aspect-[3/5] w-40 shrink-0 rounded-xl xl:w-auto"
              />
            ))}
          </div>
        ) : failed ? (
          <ErrorState
            title="Could not load recommendations"
            description={errorMessage}
            onRetry={onRetry}
          />
        ) : !items.length ? (
          <div className="rounded-xl border border-border bg-surface">
            <EmptyState
              compact
              icon={<Sparkles className="h-5 w-5" />}
              title="No recommendations yet"
              description={
                <>
                  Try Refresh picks, or{" "}
                  <PrefetchLink
                    to="/downloader"
                    className="font-medium text-primary underline underline-offset-4"
                  >
                    browse Discover
                  </PrefetchLink>{" "}
                  to find galleries and build your preferences.
                </>
              }
            />
          </div>
        ) : (
          <>
            <ul
              aria-label="Recommended galleries"
              className="-m-1 flex snap-x snap-mandatory gap-3 overflow-x-auto p-1 xl:grid xl:grid-cols-6 xl:overflow-visible"
            >
              {items.map((item, index) => {
                const key = `${item.source}:${item.galleryId}`;
                return (
                  <li
                    key={key}
                    className="w-40 shrink-0 snap-start xl:w-auto [&>article]:h-full"
                  >
                    <GalleryCard
                      item={item}
                      priority={first && index < PRIORITY_COVERS}
                      onOpen={onOpen}
                      onDownload={onDownload}
                      downloadSetup={setupStatus}
                      starting={pendingKeys.has(key)}
                      display="recommendation"
                      quietAction
                      compact
                      reasons={item.reasons}
                      ownership={{ type: ownershipFor(key) }}
                      feedback={{
                        pending: busy || feedbackPendingKeys.has(key),
                        onOpen: onFeedback,
                      }}
                    />
                  </li>
                );
              })}
            </ul>
            {items.length > 2 && (
              <p className="text-xs text-muted xl:hidden">
                Swipe horizontally to browse picks →
              </p>
            )}
          </>
        )}
      </section>
    );
  }
);
