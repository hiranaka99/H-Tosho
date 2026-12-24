import * as React from "react";
import { queryOptions, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { EyeOff, Sparkles } from "lucide-react";
import {
  compareWithCopy,
  EDITION_MATCH_LABELS,
  type BetterEditionFindView,
} from "../../../../server/src/contracts/betterEditionSearch";
import {
  betterEditionFinds,
  betterEditionSearchStatus,
} from "../../lib/api/betterEditions";
import type { DoujinSearchResult } from "../../lib/api/doujin";
import { queryKeys } from "../../lib/queryKeys";
import { EmptyState, Pager, SegmentedControl } from "../../components/ui";
import {
  BetterEditionSearchControls,
  useBetterEditionLibraries,
} from "./BetterEditionSearchControls";
import {
  BetterEditionSearchStatus,
  useSearchState,
} from "./BetterEditionSearchStatus";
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

/** One page of the finds in a view, as the tab shows it and as Next fetches it ahead. */
const findsPageQuery = (view: BetterEditionFindView, page: number) =>
  queryOptions({
    queryKey: queryKeys.betterEditions(view, page),
    queryFn: ({ signal }) =>
      betterEditionFinds(
        { view, offset: (page - 1) * PAGE_SIZE, limit: PAGE_SIZE },
        { signal }
      ),
  });

/**
 * The list and page last shown. Kept for as long as the app is open, so a
 * visit to another Discover tab or page comes back to the same place; a
 * reload opens on the first page of the waiting list.
 */
let rememberedPlace: { view: BetterEditionFindView; page: number } = {
  view: "waiting",
  page: 1,
};
function useRememberedPlace() {
  const [view, setView] = React.useState(() => rememberedPlace.view);
  const [page, setPage] = React.useState(() => rememberedPlace.page);
  React.useEffect(() => {
    rememberedPlace = { view, page };
  }, [view, page]);
  return { view, setView, page, setPage };
}

/** A link inside a sentence keeps the line's height. */
const inlineLinkClass = "text-primary underline underline-offset-4";

/**
 * Discover's Better editions tab: the libraries to search and the buttons that
 * start a search, the search's progress or outcome, then the finds a Better
 * Edition Search stored, each with the Owned Copy it improves on, waiting to
 * be reviewed or dismissed. The Settle tracker refreshes the lists when
 * a search settles and when a download is queued, fails or completes.
 * Dismissing or restoring a find changes the cached pages and Home's count at once
 * (`useFindDismissal()`), then reads only the two views and the count again,
 * never the search status.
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
  const { view, setView, page, setPage } = useRememberedPlace();
  const qc = useQueryClient();
  const finds = useQuery({
    ...findsPageQuery(view, page),
    // Another page of the same list may stand in while this one loads; the other list may not.
    placeholderData: (previous, previousQuery) =>
      previousQuery?.queryKey[1] === view ? previous : undefined,
  });
  const search = useQuery({
    queryKey: queryKeys.betterEditionSearch(),
    queryFn: betterEditionSearchStatus,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    retry: false,
  });
  const total = finds.data?.total ?? 0;
  const pageCount = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const shownPage = Math.min(page, pageCount);
  // Pointing at or focusing Next warms that page, so it shows at once.
  const prefetchNextPage = () => {
    if (shownPage < pageCount)
      void qc.prefetchQuery(findsPageQuery(view, shownPage + 1));
  };
  // Finds leave the list as they are downloaded: never stay on a page past the last.
  if (finds.data && !finds.isPlaceholderData && page > pageCount)
    setPage(pageCount);
  const cards = React.useMemo(
    () =>
      (finds.data?.items ?? []).map((find) => {
        const first = find.ownedCopies.at(0);
        return {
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
          matchEvidence: first?.match && EDITION_MATCH_LABELS[first.match],
          comparison: first && compareWithCopy(find, first),
        };
      }),
    [finds.data]
  );
  const initial = search.data ?? null;
  const state = useSearchState(initial);
  const searching = state === "searching";
  const { ticked } = useBetterEditionLibraries();

  const { changing, setDismissed, rootRef } = useFindDismissal(cards);

  return (
    <div ref={rootRef} className="flex flex-col gap-4">
      <BetterEditionSearchControls searching={searching} />
      <BetterEditionSearchStatus initial={initial} />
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
            {cards.map(
              ({ key, item, improvesOn, matchEvidence, comparison }, index) => (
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
                    matchEvidence={matchEvidence}
                    comparison={comparison}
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
              )
            )}
          </div>
          <Pager
            page={shownPage}
            count={pageCount}
            onPageChange={(target) => {
              setPage(target);
              document.querySelector("main")?.scrollTo({ top: 0 });
            }}
            onNextIntent={prefetchNextPage}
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
          description="What the search finds is listed here once it settles."
        />
      ) : !state && ticked?.length === 0 ? (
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
      ) : !state ? (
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
            state === "completed"
              ? "The last search left nothing to review."
              : `The last search ${state === "cancelled" ? "was cancelled" : "failed"} before it had searched everything.`
          }
        />
      )}
    </div>
  );
}
