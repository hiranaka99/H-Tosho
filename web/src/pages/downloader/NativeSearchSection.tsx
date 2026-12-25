/**
 * Discover → Search, scoped to a single Doujin Provider: the search card, the
 * first-run and E-Hentai setup prompts, and the paged results grid. The
 * Discover page owns the search state and the query; this section renders it.
 */
import * as React from "react";
import { Link } from "react-router";
import { Search } from "lucide-react";
import type {
  DoujinSearchResult,
  DoujinSort,
  DoujinSource,
} from "../../lib/api/doujin";
import { cn } from "../../lib/utils";
import { Card, EmptyState, Pager } from "../../components/ui";
import { GallerySelectionBar } from "../../components/GallerySelectionBar";
import type { TranslationNotice } from "../../lib/searchTranslation";
import { EHENTAI_ACCOUNT_SETTINGS_URL, SOURCE_LABELS, sortsFor } from "./state";
import { GalleryCard } from "./GalleryCard";
import { GallerySearchCard } from "./GallerySearchCard";
import { SearchFailure } from "./SearchFailure";
import { GallerySkeletonGrid } from "./GallerySkeletons";
import { SearchResultsHeader, SelectModeButton } from "./SearchResultsHeader";
import {
  GALLERY_GRID,
  gridCardProps,
  type GalleryGridProps,
} from "./galleryGrid";

/** Galleries per page of single-source results. */
export const RESULTS_PAGE_SIZE = 25;

interface NativeSearchSectionProps extends GalleryGridProps {
  source: DoujinSource;
  /** The search box draft as the page last saw it; the card buffers typing. */
  query: string;
  /** The committed search the results belong to; null before the first search. */
  searchKey: string | null;
  sort: DoujinSort;
  translationNotice: TranslationNotice | null;
  /** The "Search in" control, rendered inside the search card with the input it scopes. */
  scopeControl: React.ReactNode;
  onDraftChange: (next: string) => void;
  onCommit: (raw: string) => void;
  onSortChange: (next: DoujinSort) => void;
  /** E-Hentai needs an account before it can search. */
  showEhentaiSetup: boolean;
  /** The current page of results, or undefined before any have loaded. */
  results: DoujinSearchResult[] | undefined;
  resultCount: number;
  isFetching: boolean;
  /** A new search is loading behind the previous page's results. */
  showingStaleResults: boolean;
  searchFailed: boolean;
  searchError: unknown;
  onRetry: () => void;
  page: number;
  pageCount: number;
  onPageChange: (page: number) => void;
  /** The pointer or focus reached Next: warm that page. */
  onNextPageIntent?: () => void;
  /** Watch control for the results header; the parent owns watched-search state. */
  watchControl: React.ReactNode;
}

export function NativeSearchSection({
  source,
  query,
  searchKey,
  sort,
  translationNotice,
  scopeControl,
  onDraftChange,
  onCommit,
  onSortChange,
  showEhentaiSetup,
  results,
  resultCount,
  isFetching,
  showingStaleResults,
  searchFailed,
  searchError,
  onRetry,
  page,
  pageCount,
  onPageChange,
  onNextPageIntent,
  watchControl,
  ...grid
}: NativeSearchSectionProps) {
  const { selectMode, onToggleSelectMode, selectionActions, showSelection } =
    grid;
  return (
    <>
      <GallerySearchCard
        draft={query}
        source={source}
        placeholder="Keyword, tag, artist, gallery ID or URL…"
        busy={isFetching}
        sort={sort}
        sorts={sortsFor(source)}
        translationNotice={translationNotice}
        scopeControl={scopeControl}
        onDraftChange={onDraftChange}
        onCommit={onCommit}
        onSortChange={onSortChange}
      />

      {(showEhentaiSetup || searchKey === null) && showSelection && (
        <GallerySelectionBar {...selectionActions} />
      )}

      {/* Before the first search there is nothing below the bar — give it a purpose. */}
      {(showEhentaiSetup || searchKey === null) && (
        <Card className="flex items-center justify-center">
          <EmptyState
            icon={<Search className="h-8 w-8" />}
            title={
              showEhentaiSetup
                ? "Set up E-Hentai search"
                : "Search for galleries"
            }
            description={
              showEhentaiSetup ? (
                <>
                  Save your E-Hentai or ExHentai account in{" "}
                  <Link
                    to={EHENTAI_ACCOUNT_SETTINGS_URL}
                    className="underline underline-offset-2 hover:text-foreground"
                  >
                    Settings
                  </Link>{" "}
                  to search this source.
                </>
              ) : (
                "Search one source with its own sort and filters. Choose Watch on a search to have new releases land in Following."
              )
            }
          />
        </Card>
      )}

      {/* Results grid */}
      {!showEhentaiSetup && searchKey !== null && (
        <div>
          <SearchResultsHeader
            status={
              isFetching
                ? "Searching…"
                : results
                  ? pageCount > 1
                    ? `Showing ${(page - 1) * RESULTS_PAGE_SIZE + 1}–${Math.min(page * RESULTS_PAGE_SIZE, resultCount)} of ${resultCount} galleries on ${SOURCE_LABELS[source]}`
                    : `${resultCount} ${resultCount === 1 ? "gallery" : "galleries"} on ${SOURCE_LABELS[source]}`
                  : ""
            }
            actions={
              <>
                {watchControl}
                {(!!results?.length || selectMode) && (
                  <SelectModeButton
                    selectMode={selectMode}
                    onToggle={onToggleSelectMode}
                  />
                )}
              </>
            }
          />
          {showSelection && <GallerySelectionBar {...selectionActions} />}
          {searchFailed ? (
            <SearchFailure
              title="Search failed"
              subject={SOURCE_LABELS[source]}
              error={searchError}
              onRetry={onRetry}
            />
          ) : // placeholderData keeps the previous grid mounted during a refetch —
          // the skeleton only shows before any results exist.
          isFetching && !results ? (
            <GallerySkeletonGrid label={`Searching ${SOURCE_LABELS[source]}`} />
          ) : results && results.length > 0 ? (
            <>
              <div
                aria-busy={showingStaleResults}
                inert={showingStaleResults}
                className={cn(
                  GALLERY_GRID,
                  "transition-opacity duration-150",
                  showingStaleResults && "opacity-50"
                )}
              >
                {results.map((item, index) => (
                  <GalleryCard
                    key={item.source + item.galleryId}
                    {...gridCardProps(grid, item, index)}
                    quietAction
                  />
                ))}
              </div>
              <Pager
                page={page}
                count={pageCount}
                onPageChange={onPageChange}
                onNextIntent={onNextPageIntent}
              />
            </>
          ) : (
            <EmptyState
              icon={<Search className="h-8 w-8" />}
              title="No results"
              description={`No galleries found for “${searchKey}” on ${SOURCE_LABELS[source]}.`}
            />
          )}
        </div>
      )}
    </>
  );
}
