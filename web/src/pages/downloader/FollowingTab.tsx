/**
 * Discover → Following: the inbox of finds from watched searches leads, with
 * keyboard triage and filters; watch upkeep lives in a side sheet. The
 * Discover page owns the feed (it also feeds selection and the inbox count);
 * this tab renders it and owns the triage focus and the Manage watches sheet.
 */
import * as React from "react";
import {
  CheckCheck,
  CheckSquare,
  FunnelX,
  Inbox,
  Plus,
  Settings2,
} from "lucide-react";
import type { DoujinSearchResult, DoujinSource } from "../../lib/api/doujin";
import type { WatchedSearchSummary } from "../../../../server/src/contracts/following";
import { eventElement } from "../../lib/utils";
import { useStableCallback } from "../../lib/useStableCallback";
import {
  Button,
  EmptyState,
  ErrorState,
  Pager,
  SegmentedControl,
  Select,
} from "../../components/ui";
import { GallerySelectionBar } from "../../components/GallerySelectionBar";
import {
  SOURCE_LABELS,
  writeFollowingScrollTop,
  type SearchScope,
} from "./state";
import { GalleryCard, PRIORITY_COVERS } from "./GalleryCard";
import {
  FollowingCheckStatus,
  formatCheckTime,
  nextScheduledCheck,
} from "./FollowingCheckStatus";
import { SearchFailure } from "./SearchFailure";
import { GallerySkeletonGrid } from "./GallerySkeletons";
import { WatchableSourceOptions } from "./WatchableSourceOptions";
import { galleryKey } from "./ownership";
import type { WatchedFeedValue } from "./useWatchedFeed";
import type { GalleryGridProps } from "./galleryGrid";
import { lazyDialog, lazyPart } from "../../lib/lazyPart";

const WatchedManagerDrawer = lazyDialog(
  () =>
    import("./WatchedSearchControls").then((m) => ({
      default: m.WatchedManagerDrawer,
    })),
  (props) => (props.open ? () => props.onOpenChange(false) : null)
);
const SuggestedFollows = lazyPart(() =>
  import("./SuggestedFollows").then((m) => ({
    default: m.SuggestedFollows,
  }))
);

interface FollowingTabProps extends GalleryGridProps {
  feed: WatchedFeedValue;
  watches: WatchedSearchSummary[] | undefined;
  /** The Search tab's scopes, offered by suggested follows. */
  searchScopes: { id: SearchScope; label: string }[];
  /** This history entry's key for remembering the Following scroll position. */
  followingEntry: string;
  /** Scroll position to restore on Back, if this entry remembered one. */
  followingScrollTop: number | undefined;
  /** Opens a watched search in the Search tab. */
  onOpenSearch: (source: DoujinSource, query: string) => void;
}

export function FollowingTab({
  feed,
  watches,
  searchScopes,
  followingEntry,
  followingScrollTop,
  onOpenSearch,
  onOpen,
  onDownload,
  downloadStatus,
  startingKeys,
  ownershipFor,
  selectMode,
  onToggleSelectMode,
  selectedKeys,
  onToggleSelect,
  selectionActions,
  showSelection,
}: FollowingTabProps) {
  const {
    filtersActive,
    clearFilters,
    feedView,
    setFeedView,
    feedSource,
    setFeedSource,
    feedWatch,
    setFeedWatch,
    feedFolder,
    setFeedFolder,
    foldersQuery,
    setFeedPage,
    galleryFeed,
    feedWatches,
    feedLoading,
    feedFailed,
    feedError,
    retryFeed,
    feedItems,
    feedMetaByKey,
    feedPageCount,
    feedCurPage,
    feedPageItems,
    reviewGallery,
  } = feed;

  const [manageWatchesOpen, setManageWatchesOpen] = React.useState(false);
  const [manageWatchesMounted, setManageWatchesMounted] = React.useState(false);
  const manageWatchesTrigger = React.useRef<HTMLElement | null>(null);
  const openManageWatches = () => {
    manageWatchesTrigger.current =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    setManageWatchesMounted(true);
    setManageWatchesOpen(true);
  };

  const folderCount = foldersQuery.data?.length ?? 0;
  const showFolderFilter = folderCount > 0 || feedFolder !== "";
  // Filters appear once there is something to choose between, and stay put while narrowing.
  const showWatchFilter = (watches?.length ?? 0) > 1 || feedWatch !== "";
  const showSourceFilter = React.useMemo(
    () =>
      new Set((watches ?? []).map((watch) => watch.source)).size > 1 ||
      feedSource !== "",
    [watches, feedSource]
  );

  // ---------------- Following triage ----------------
  // A dismissed card leaves Inbox at once, and focus moves to the next find's
  // Dismiss (the previous one's at the end) so keyboard triage continues where
  // it was. If the dismissal fails, the card and focus come back.
  const feedGridRef = React.useRef<HTMLDivElement>(null);
  const refocusAfterDismiss = React.useRef<{
    index: number;
    key: string;
  } | null>(null);
  /** A card whose dismissal failed, and where focus went when it left. */
  const refocusAfterRollback = React.useRef<{
    key: string;
    movedTo: Element | null;
  } | null>(null);
  /** Where focus went after each pending dismissal moved it. */
  const movedFocus = React.useRef(new Map<string, Element | null>());
  const reviewAction = (key: string) =>
    feedGridRef.current?.querySelector<HTMLElement>(
      `[data-feed-key="${CSS.escape(key)}"] [data-review-action]`
    ) ?? null;
  const returnFocus = () => {
    const pending = refocusAfterRollback.current;
    const action = pending && reviewAction(pending.key);
    if (!pending || !action) return;
    refocusAfterRollback.current = null;
    // Only take focus back from where the dismissal put it.
    const active = document.activeElement;
    if (active === pending.movedTo || !active || active === document.body)
      action.focus();
  };
  const triageGallery = useStableCallback(
    (item: DoujinSearchResult, reviewed: boolean) => {
      const key = galleryKey(item);
      const leaves = reviewed && feedView === "inbox";
      if (leaves)
        refocusAfterDismiss.current = {
          index: feedPageItems.findIndex((entry) => galleryKey(entry) === key),
          key,
        };
      void (async () => {
        const ok = await reviewGallery(item, reviewed);
        const movedTo = movedFocus.current.get(key);
        movedFocus.current.delete(key);
        if (ok || !leaves || movedTo === undefined) return;
        refocusAfterRollback.current = { key, movedTo };
        returnFocus();
      })();
    }
  );
  React.useLayoutEffect(() => {
    returnFocus();
    const pending = refocusAfterDismiss.current;
    if (
      !pending ||
      feedPageItems.some((item) => galleryKey(item) === pending.key)
    )
      return;
    refocusAfterDismiss.current = null;
    // Respect a user who has already moved focus somewhere else.
    if (document.activeElement && document.activeElement !== document.body)
      return;
    const actions = [
      ...(feedGridRef.current?.querySelectorAll<HTMLElement>(
        "[data-review-action]"
      ) ?? []),
    ];
    const target =
      actions[Math.min(Math.max(pending.index, 0), actions.length - 1)] ??
      document.querySelector<HTMLElement>("[data-feed-empty-action]");
    target?.focus();
    movedFocus.current.set(pending.key, target ?? null);
  });
  const filterByWatch = React.useCallback(
    (searchId: number) => {
      setFeedWatch(String(searchId));
      setFeedPage(1);
    },
    [setFeedWatch, setFeedPage]
  );
  /** j/k move between finds, d dismisses, u restores: the inbox works without a pointer. */
  const onFeedKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || selectMode) return;
    const target = eventElement(event.target);
    const card = target?.closest<HTMLElement>("[data-feed-card]");
    if (!target || !card || target.closest("input, select, textarea")) return;
    const key = event.key.toLowerCase();
    if (key === "j" || key === "k") {
      const cards = [
        ...(feedGridRef.current?.querySelectorAll<HTMLElement>(
          "[data-feed-card]"
        ) ?? []),
      ];
      const next = cards[cards.indexOf(card) + (key === "j" ? 1 : -1)];
      if (!next) return;
      event.preventDefault();
      const onAction = target.closest("[data-review-action]") !== null;
      (onAction
        ? next.querySelector<HTMLElement>("[data-review-action]")
        : next.querySelector<HTMLElement>("article > button")
      )?.focus();
    } else if (key === "d" || key === "u") {
      const action = card.querySelector<HTMLButtonElement>(
        `[data-review-action="${key === "d" ? "dismiss" : "restore"}"]`
      );
      if (!action || action.disabled) return;
      event.preventDefault();
      action.click();
    }
  };
  const nextCheck = React.useMemo(
    () => nextScheduledCheck(watches ?? []),
    [watches]
  );

  return (
    <div className="flex flex-col gap-4">
      <section aria-label="Watched discoveries" className="flex flex-col gap-3">
        <div className="flex flex-col gap-1">
          <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl
                items={[
                  {
                    id: "inbox" as const,
                    label: `Inbox${galleryFeed ? ` (${galleryFeed.inboxCount})` : ""}`,
                  },
                  {
                    id: "history" as const,
                    label: `All finds${galleryFeed ? ` (${galleryFeed.historyCount})` : ""}`,
                  },
                ]}
                value={feedView}
                onChange={(view) => {
                  setFeedView(view);
                  setFeedPage(1);
                }}
                label="Discovery view"
                itemClassName="min-h-11"
              />
              <Button
                size="sm"
                className="h-11"
                variant={selectMode ? "default" : "outline"}
                aria-pressed={selectMode}
                onClick={onToggleSelectMode}
                disabled={!feedItems.length && !selectedKeys.size}
              >
                <CheckSquare className="h-3.5 w-3.5" />
                {selectMode ? "Done selecting" : "Select galleries"}
              </Button>
            </div>
            <Button
              size="sm"
              className="h-11"
              variant="outline"
              onClick={openManageWatches}
            >
              <Settings2 className="h-3.5 w-3.5" />
              Manage watches{watches ? ` (${watches.length})` : ""}
            </Button>
          </div>
          {watches && watches.length > 0 && (
            <FollowingCheckStatus watches={watches} />
          )}
        </div>
        {(showFolderFilter || showWatchFilter || showSourceFilter) && (
          <div className="flex min-w-0 flex-wrap items-end gap-3">
            {showFolderFilter && (
              <label className="flex min-w-[9rem] flex-1 flex-col gap-1 text-xs font-medium text-muted lg:max-w-xs">
                Folder
                <Select
                  className="h-11"
                  aria-label="Filter discoveries by folder"
                  value={feedFolder}
                  onChange={(event) => {
                    setFeedFolder(event.target.value);
                    setFeedWatch("");
                    setFeedPage(1);
                  }}
                  disabled={!foldersQuery.isSuccess}
                >
                  <option value="">All folders</option>
                  <option value="unfiled">Unfiled</option>
                  {(foldersQuery.data ?? []).map((folder) => (
                    <option key={folder.id} value={folder.id}>
                      {folder.name}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            {showWatchFilter && (
              <label className="flex min-w-[9rem] flex-1 flex-col gap-1 text-xs font-medium text-muted lg:max-w-xs">
                Watch
                <Select
                  className="h-11"
                  aria-label="Filter discoveries by watch"
                  value={feedWatch}
                  onChange={(event) => {
                    setFeedWatch(event.target.value);
                    setFeedPage(1);
                  }}
                >
                  <option value="">All watches</option>
                  {feedWatches?.map((watch) => (
                    <option key={watch.id} value={watch.id}>
                      {SOURCE_LABELS[watch.source]} · {watch.watchLabel}
                      {watch.removed ? " (removed watch)" : ""}
                    </option>
                  ))}
                </Select>
              </label>
            )}
            {showSourceFilter && (
              <label className="flex min-w-[9rem] flex-1 flex-col gap-1 text-xs font-medium text-muted lg:max-w-[12rem]">
                Source
                <Select
                  className="h-11"
                  aria-label="Filter discoveries by source"
                  value={feedSource}
                  onChange={(event) => {
                    setFeedSource(event.target.value);
                    setFeedPage(1);
                  }}
                >
                  <option value="">All sources</option>
                  <WatchableSourceOptions />
                </Select>
              </label>
            )}
            {filtersActive && (
              <Button
                size="sm"
                variant="ghost"
                className="h-11"
                onClick={clearFilters}
              >
                <FunnelX aria-hidden="true" className="h-3.5 w-3.5" />
                Clear filters
              </Button>
            )}
          </div>
        )}
        {foldersQuery.error && (
          <ErrorState
            title="Could not load folder filters"
            description={foldersQuery.error.message}
            onRetry={() => void foldersQuery.refetch()}
          />
        )}
        {showSelection && <GallerySelectionBar {...selectionActions} />}
        {feedFailed ? (
          <SearchFailure
            title="Could not load discoveries"
            subject="Your discoveries"
            error={feedError}
            onRetry={() => void retryFeed()}
          />
        ) : !galleryFeed && feedLoading ? (
          <GallerySkeletonGrid label="Loading discoveries" count={6} />
        ) : feedItems.length ? (
          <>
            <div
              ref={feedGridRef}
              onKeyDown={onFeedKeyDown}
              className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6"
            >
              {feedPageItems.map((item, index) => {
                const key = `${item.source}:${item.galleryId}`,
                  meta = feedMetaByKey.get(key);
                return (
                  <div
                    key={key}
                    data-feed-card
                    data-feed-key={key}
                    className="flex min-w-0 flex-col [&>article]:flex-1"
                  >
                    <GalleryCard
                      item={item}
                      priority={index < PRIORITY_COVERS}
                      onOpen={onOpen}
                      starting={startingKeys.has(key)}
                      onDownload={onDownload}
                      downloadSetup={downloadStatus}
                      ownership={ownershipFor(item)}
                      selection={{
                        mode: selectMode ? "select" : "browse",
                        selected: selectedKeys.has(key),
                        onToggle: onToggleSelect,
                      }}
                      display="discovery"
                      review={{
                        state: meta?.reviewedAt ? "reviewed" : "unreviewed",
                        onChange: triageGallery,
                      }}
                      origin={
                        meta
                          ? {
                              searchId: meta.searchId,
                              label: meta.watchLabel,
                              query: meta.query,
                              foundAt: meta.foundAt,
                              removed: meta.watchRemoved,
                            }
                          : undefined
                      }
                      onOriginSelect={filterByWatch}
                    />
                  </div>
                );
              })}
            </div>
            <p className="hidden text-center text-xs text-muted pointer-fine:lg:block">
              Keyboard:{" "}
              <kbd className="rounded border border-border-2 bg-surface-2 px-1 font-mono text-foreground">
                j
              </kbd>{" "}
              /{" "}
              <kbd className="rounded border border-border-2 bg-surface-2 px-1 font-mono text-foreground">
                k
              </kbd>{" "}
              move between finds ·{" "}
              <kbd className="rounded border border-border-2 bg-surface-2 px-1 font-mono text-foreground">
                d
              </kbd>{" "}
              dismiss ·{" "}
              <kbd className="rounded border border-border-2 bg-surface-2 px-1 font-mono text-foreground">
                u
              </kbd>{" "}
              return to Inbox
            </p>
            <Pager
              page={feedCurPage}
              count={feedPageCount}
              onPageChange={(targetPage) => {
                setFeedPage(targetPage);
                document.querySelector("main")?.scrollTo({ top: 0 });
              }}
            />
          </>
        ) : (
          <div className="flex flex-col items-center">
            {filtersActive ? (
              <>
                <EmptyState
                  icon={<FunnelX className="h-8 w-8" />}
                  title="No matching finds"
                  description={
                    feedView === "inbox"
                      ? "Nothing in Inbox matches these filters."
                      : "No finds match these filters."
                  }
                />
                <Button
                  data-feed-empty-action
                  variant="outline"
                  className="-mt-6 mb-10 min-h-11"
                  onClick={clearFilters}
                >
                  <FunnelX className="h-3.5 w-3.5" />
                  Clear filters
                </Button>
              </>
            ) : watches?.length === 0 ? (
              <>
                <EmptyState
                  icon={<Inbox className="h-8 w-8" />}
                  title="Nothing followed yet"
                  description="Choose Watch on any search, or add a search to follow here. New finds land in Inbox for review."
                />
                <Button
                  data-feed-empty-action
                  variant="outline"
                  className="-mt-6 mb-10 min-h-11"
                  onClick={openManageWatches}
                >
                  <Plus className="h-3.5 w-3.5" />
                  Add a watched search
                </Button>
              </>
            ) : feedView === "inbox" ? (
              <>
                <EmptyState
                  icon={<CheckCheck className="h-8 w-8" />}
                  title="All caught up"
                  description={
                    nextCheck ? (
                      <>
                        Next check at{" "}
                        <time dateTime={nextCheck}>
                          {formatCheckTime(nextCheck)}
                        </time>
                        . New finds will land here.
                      </>
                    ) : (
                      "Automatic checks are off. Use Check now above to look for new finds."
                    )
                  }
                />
                {(galleryFeed?.historyCount ?? 0) > 0 && (
                  <Button
                    data-feed-empty-action
                    variant="outline"
                    className="-mt-6 mb-10 min-h-11"
                    onClick={() => {
                      setFeedView("history");
                      setFeedPage(1);
                    }}
                  >
                    Browse all finds
                  </Button>
                )}
              </>
            ) : (
              <EmptyState
                icon={<Inbox className="h-8 w-8" />}
                title="No finds yet"
                description="Every find from your watched searches is kept here, including the ones you dismiss."
              />
            )}
          </div>
        )}
      </section>
      <React.Suspense fallback={null}>
        <SuggestedFollows
          searchScopes={searchScopes}
          onSearch={(link) => {
            const main = link.closest("main");
            if (main) writeFollowingScrollTop(followingEntry, main.scrollTop);
          }}
          restoreScrollTop={
            !galleryFeed && feedLoading ? undefined : followingScrollTop
          }
        />
        {manageWatchesMounted && (
          <WatchedManagerDrawer
            open={manageWatchesOpen}
            onOpenChange={setManageWatchesOpen}
            returnFocusTo={manageWatchesTrigger}
            onOpenSearch={onOpenSearch}
          />
        )}
      </React.Suspense>
    </div>
  );
}
