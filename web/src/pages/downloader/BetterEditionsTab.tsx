import * as React from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { EyeOff, Sparkles } from "lucide-react";
import type { BetterEditionFindView } from "../../../../server/src/contracts/betterEditionSearch";
import { api, type DoujinSearchResult } from "../../lib/api";
import { queryKeys } from "../../lib/queryKeys";
import { EmptyState, Pager, SegmentedControl } from "../../components/ui";
import {
  BetterEditionSearchControls,
  useBetterEditionLibraries,
} from "./BetterEditionSearchControls";
import {
  GalleryCard,
  PRIORITY_COVERS,
  type ReviewWording,
} from "./GalleryCard";
import { GallerySkeletonGrid } from "./GallerySkeletons";
import { SearchFailure } from "./SearchFailure";
import type { GalleryOwnership } from "./ownership";
import type { DownloadSetup } from "./state";
import { useFindDismissal } from "./useFindDismissal";

const PAGE_SIZE = 12;
/** Every find is a Better Edition by construction: the search stored nothing else. */
const BETTER_EDITION: GalleryOwnership = { type: "better-edition" };

/** The two lists of finds, as the filter names them. */
const VIEWS = [
  { id: "waiting", label: "Waiting" },
  { id: "dismissed", label: "Dismissed" },
] as const satisfies readonly { id: BetterEditionFindView; label: string }[];
/** Dismiss and Restore on a find's card, in this tab's words. */
const FIND_WORDING: ReviewWording = {
  dismissHint: "Remove from the waiting list; it stays under Dismissed",
  restoreHint: "Return to the waiting list",
  restoreName: (title) => `Restore ${title}`,
};

const linkClass =
  "inline-flex min-h-8 items-center text-primary underline underline-offset-4 max-lg:min-h-11 pointer-coarse:min-h-11";
/** A link inside a sentence keeps the line's height. */
const inlineLinkClass = "text-primary underline underline-offset-4";

/**
 * Discover's Better editions tab: the libraries to search and the buttons that
 * start a search, then the finds a Better Edition Search stored, each with the
 * Owned Copy it improves on, waiting to be reviewed or dismissed. The lists
 * and the search status share the `queryKeys.betterEditions()` prefix, which
 * the Settle tracker refreshes when a search settles and when a download
 * completes, and this tab when a find is dismissed or restored.
 */
export function BetterEditionsTab({
  onOpen,
  onDownload,
  downloadSetup,
  pendingKeys,
}: {
  /** Opens the gallery's details and page preview. */
  onOpen: (item: DoujinSearchResult) => void;
  /** Starts the shared download workflow, which opens the review. */
  onDownload: (item: DoujinSearchResult) => void;
  downloadSetup: DownloadSetup["status"];
  /** Galleries whose download is being checked for duplicates. */
  pendingKeys: ReadonlySet<string>;
}) {
  const [view, setView] = React.useState<BetterEditionFindView>("waiting");
  const [page, setPage] = React.useState(1);
  const finds = useQuery({
    queryKey: queryKeys.betterEditions(view, page),
    queryFn: () =>
      api.betterEditionFinds({
        view,
        offset: (page - 1) * PAGE_SIZE,
        limit: PAGE_SIZE,
      }),
    // Another page of the same list may stand in while this one loads; the other list may not.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === view ? previous : undefined,
  });
  const search = useQuery({
    queryKey: queryKeys.betterEditions("search"),
    queryFn: api.betterEditionSearchStatus,
  });
  const total = finds.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  // Finds leave the list as they are downloaded: never stay on a page past the last.
  if (finds.data && !finds.isPlaceholderData && page > pageCount)
    setPage(pageCount);
  const cards = React.useMemo(
    () =>
      (finds.data?.items ?? []).map((find) => ({
        key: `${find.source}:${find.galleryId}`,
        item: {
          source: find.source,
          galleryId: find.galleryId,
          title: find.title,
          coverUrl: find.coverUrl,
          tags: [],
          artists: find.artists,
          language: find.language,
          pageCount: find.pageCount,
          // The gallery's own link is what gets downloaded.
          ...(find.url ? { url: find.url } : {}),
        } satisfies DoujinSearchResult,
        improvesOn: find.ownedCopies.map((copy) => copy.title),
      })),
    [finds.data]
  );
  const task = search.data ?? null;
  const searching = task?.status === "queued" || task?.status === "running";
  const { ticked } = useBetterEditionLibraries();

  const { changing, setDismissed, rootRef } = useFindDismissal(cards);

  return (
    <div ref={rootRef} className="flex flex-col gap-4">
      <BetterEditionSearchControls searching={searching} />
      {searching && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 text-sm text-muted">
          <p role="status" className="min-w-0">
            A Better Edition Search is running. This list refreshes when it
            finishes.
          </p>
          <Link className={linkClass} to={`/jobs?job=${task.id}`}>
            View Task
          </Link>
        </div>
      )}
      <SegmentedControl
        items={VIEWS}
        value={view}
        onChange={(next) => {
          setView(next);
          setPage(1);
        }}
        label="Finds shown"
        className="self-start"
        itemClassName="min-h-11"
      />
      {finds.isError ? (
        <SearchFailure
          title="Could not load better editions"
          subject="Your better editions"
          error={finds.error}
          onRetry={() => void finds.refetch()}
        />
      ) : !finds.data || (!cards.length && search.isPending) ? (
        <GallerySkeletonGrid label="Loading better editions" count={6} />
      ) : cards.length ? (
        <>
          <h2 className="text-sm font-medium">
            {view === "dismissed"
              ? `${total} dismissed`
              : `${total} better ${total === 1 ? "edition" : "editions"} waiting`}
          </h2>
          <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
            {cards.map(({ key, item, improvesOn }, index) => (
              <div
                key={key}
                data-better-edition-find
                className="flex min-w-0 flex-col [&>article]:flex-1"
              >
                <GalleryCard
                  item={item}
                  priority={index < PRIORITY_COVERS}
                  onOpen={onOpen}
                  onDownload={onDownload}
                  starting={pendingKeys.has(key)}
                  downloadSetup={downloadSetup}
                  ownership={BETTER_EDITION}
                  display="discovery"
                  improvesOn={improvesOn}
                  review={{
                    state: changing.has(key)
                      ? "pending"
                      : view === "dismissed"
                        ? "reviewed"
                        : "unreviewed",
                    onChange: setDismissed,
                    wording: FIND_WORDING,
                  }}
                />
              </div>
            ))}
          </div>
          <Pager
            page={Math.min(page, pageCount)}
            count={pageCount}
            onPageChange={(target) => {
              setPage(target);
              document.querySelector("main")?.scrollTo({ top: 0 });
            }}
          />
        </>
      ) : view === "dismissed" ? (
        <EmptyState
          icon={<EyeOff className="h-8 w-8" />}
          title="No dismissed finds"
          description="A find you dismiss is listed here, where you can restore it."
        />
      ) : searching ? (
        <EmptyState
          icon={<Sparkles className="h-8 w-8" />}
          title="Nothing listed yet"
          description="What the search finds is listed here when it finishes."
        />
      ) : !task && ticked?.length === 0 ? (
        <EmptyState
          icon={<Sparkles className="h-8 w-8" />}
          title="No libraries ticked"
          description={
            <>
              Tick the libraries to search, then choose Find better editions. To
              search one series, open its ⋮ menu on{" "}
              <Link className={inlineLinkClass} to="/libraries">
                Libraries
              </Link>
              .
            </>
          }
        />
      ) : !task ? (
        <EmptyState
          icon={<Sparkles className="h-8 w-8" />}
          title="No search yet"
          description="Choose Find better editions. Uncensored or decensored editions of the galleries in the ticked libraries are listed here."
        />
      ) : (
        <EmptyState
          icon={<Sparkles className="h-8 w-8" />}
          title="No better editions waiting"
          description={
            task.status === "completed" ? (
              "The last search left nothing to review."
            ) : (
              <>
                The last search{" "}
                {task.status === "cancelled" ? "was cancelled" : "failed"}{" "}
                before it finished.{" "}
                <Link className={inlineLinkClass} to={`/jobs?job=${task.id}`}>
                  View Task
                </Link>
              </>
            )
          }
        />
      )}
    </div>
  );
}
