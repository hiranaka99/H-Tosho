/**
 * Discover → Search, scoped to a single Doujin Provider: the search card, the
 * first-run and E-Hentai setup prompts, and the paged results grid. The
 * Discover page owns the search state and the query; this section renders it.
 */
import * as React from "react";
import { Link } from "react-router";
import { Search, Loader2 } from "lucide-react";
import type {
  DoujinSearchResult,
  DoujinSort,
  DoujinSource,
} from "../../lib/api/doujin";
import { cn } from "../../lib/utils";
import {
  Button,
  Card,
  CardContent,
  EmptyState,
  Pager,
  Select,
} from "../../components/ui";
import { GallerySearchInput } from "../../components/GallerySearchInput";
import { GallerySelectionBar } from "../../components/GallerySelectionBar";
import { EHENTAI_ACCOUNT_SETTINGS_URL, SOURCE_LABELS, sortsFor } from "./state";
import { GalleryCard, PRIORITY_COVERS } from "./GalleryCard";
import { useBufferedDraft } from "./useBufferedDraft";
import { SearchHint } from "./SearchHint";
import { SearchFailure } from "./SearchFailure";
import { GallerySkeletonGrid } from "./GallerySkeletons";
import { SearchResultsHeader, SelectModeButton } from "./SearchResultsHeader";
import type { GalleryGridProps } from "./galleryGrid";

/** Galleries per page of single-source results. */
export const RESULTS_PAGE_SIZE = 25;

export type TranslationNotice = { query: string; issues: string[] };

const NativeSearchCard = React.memo(function NativeSearchCard({
  query,
  source,
  sort,
  isFetching,
  translationNotice,
  searchInControl,
  onDraftChange,
  onCommit,
  onSortChange,
}: {
  query: string;
  source: DoujinSource;
  sort: DoujinSort;
  isFetching: boolean;
  translationNotice: TranslationNotice | null;
  searchInControl: React.ReactNode;
  onDraftChange: (next: string) => void;
  onCommit: (raw: string) => void;
  onSortChange: (next: DoujinSort) => void;
}) {
  const draft = useBufferedDraft(query, onDraftChange);
  const runSearch = (e: React.FormEvent) => {
    e.preventDefault();
    onCommit(draft.flush());
  };

  return (
    <Card>
      <CardContent className="flex flex-col gap-3">
        {searchInControl}
        <form
          onSubmit={runSearch}
          onBlur={() => draft.flush()}
          className="flex flex-col gap-2 sm:flex-row"
        >
          <div className="flex min-w-0 flex-1 gap-2">
            <GallerySearchInput
              value={draft.value}
              onChange={draft.change}
              source={source}
              label="Search galleries"
              describedBy="search-hint"
              placeholder="Keyword, tag, artist, gallery ID or URL…"
              clearLabel="Clear search input"
              className="h-11"
            />
            <Button
              className="h-11 shrink-0"
              type="submit"
              disabled={isFetching || !draft.value.trim()}
            >
              {isFetching ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Search className="h-4 w-4" />
              )}{" "}
              Search
            </Button>
          </div>
          {/* Popularity ordering — mirrors each source's own sort controls. The
              sort travels as a separate field, so its syntax never appears in the search box. */}
          {sortsFor(source).length > 1 && (
            <Select
              value={sort}
              onChange={(e) => {
                const chosen = sortsFor(source).find(
                  (option) => option.value === e.target.value
                );
                if (chosen) onSortChange(chosen.value);
              }}
              aria-label="Sort results"
              className="h-11 min-w-0 w-full shrink-0 text-sm sm:w-44"
            >
              {sortsFor(source).map((s) => (
                <option key={s.value} value={s.value}>
                  {s.label}
                </option>
              ))}
            </Select>
          )}
        </form>
        <SearchHint id="search-hint" />
        {translationNotice?.query === draft.value &&
          translationNotice.issues.length > 0 && (
            <p
              role="status"
              aria-label="Search query translation"
              className="break-words text-sm text-muted"
            >
              {translationNotice.issues.join(" ")} Review the query, then choose
              Search.
            </p>
          )}
      </CardContent>
    </Card>
  );
});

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
}: NativeSearchSectionProps) {
  return (
    <>
      <NativeSearchCard
        query={query}
        source={source}
        sort={sort}
        isFetching={isFetching}
        translationNotice={translationNotice}
        searchInControl={scopeControl}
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
                  "grid grid-cols-1 gap-3 transition-opacity duration-150 min-[420px]:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6",
                  showingStaleResults && "opacity-50"
                )}
              >
                {results.map((item, index) => (
                  <GalleryCard
                    key={item.source + item.galleryId}
                    item={item}
                    priority={index < PRIORITY_COVERS}
                    onOpen={onOpen}
                    starting={startingKeys.has(
                      `${item.source}:${item.galleryId}`
                    )}
                    onDownload={onDownload}
                    downloadSetup={downloadStatus}
                    quietAction
                    ownership={ownershipFor(item)}
                    selection={{
                      mode: selectMode ? "select" : "browse",
                      selected: selectedKeys.has(
                        `${item.source}:${item.galleryId}`
                      ),
                      onToggle: onToggleSelect,
                    }}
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
