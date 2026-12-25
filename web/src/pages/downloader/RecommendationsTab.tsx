/**
 * Discover → For you: the daily recommendation picks, the libraries they are
 * drawn from, what shapes them, and dismissed galleries to undo. The Discover
 * page owns the recommendation state (it also feeds ownership, selection and
 * the feedback dialog); this tab renders it.
 */
import * as React from "react";
import { CheckSquare, Loader2, RotateCcw, Sparkles } from "lucide-react";
import { cn } from "../../lib/utils";
import {
  Badge,
  Button,
  Card,
  Disclosure,
  EmptyState,
  ErrorState,
  Spinner,
} from "../../components/ui";
import { GallerySelectionBar } from "../../components/GallerySelectionBar";
import { GalleryCard } from "./GalleryCard";
import { LibraryChip, LibraryChips } from "./LibraryChips";
import type { RecommendationsValue } from "./useRecommendations";
import {
  GALLERY_GRID,
  gridCardProps,
  type GalleryGridProps,
} from "./galleryGrid";
import { lazyPart } from "../../lib/lazyPart";

const RecommendationFeedbackManager = lazyPart(() =>
  import("../../components/RecommendationFeedback").then((m) => ({
    default: m.RecommendationFeedbackManager,
  }))
);

interface RecommendationsTabProps extends GalleryGridProps {
  recommendations: RecommendationsValue;
}

export function RecommendationsTab({
  recommendations,
  ...grid
}: RecommendationsTabProps) {
  const {
    selectMode,
    onToggleSelectMode,
    selectedKeys,
    selectionActions,
    showSelection,
  } = grid;
  const {
    recs,
    recsLoading,
    recsFailed,
    recsError,
    refetchRecs,
    recsRefreshing,
    doRefreshRecs,
    visibleRecs,
    dismissedGalleries,
    pendingKeys,
    setFeedbackItem,
    feedbackQuery,
    updateFeedback,
    undoDismissGallery,
    recLibs,
    recSettings,
    recLibraryPendingIds,
    toggleRecLibrary,
  } = recommendations;
  // A refresh replaces every pick, so it holds every card's actions; feedback
  // on one card holds only that card, and a library save only that library.
  // Saved feedback and libraries can still change the picks, so a refresh
  // waits for them.
  const busy = recsRefreshing || recsLoading;
  const saving = pendingKeys.size > 0 || recLibraryPendingIds.size > 0;
  return (
    <div className="flex flex-col gap-4">
      <Card className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          {recLibs && recLibs.length > 0 && (
            <LibraryChips
              label="Libraries used for recommendations"
              caption="Include libraries"
            >
              {recLibs.map((lib) => {
                const included = !recSettings?.excludedLibraryIds.includes(
                  lib.id
                );
                const pending = recLibraryPendingIds.has(lib.id);
                return (
                  <LibraryChip
                    key={lib.id}
                    name={lib.name}
                    on={included}
                    pending={pending}
                    disabled={!recSettings || pending || busy}
                    title={
                      included
                        ? `Exclude ${lib.name} from your recommendations`
                        : `Include ${lib.name} in your recommendations`
                    }
                    onToggle={() => void toggleRecLibrary(lib)}
                  />
                );
              })}
            </LibraryChips>
          )}
          <div className="grid grid-cols-2 items-center gap-2 sm:ml-auto sm:flex sm:shrink-0 sm:flex-wrap">
            {recs?.mode === "popular" && (
              <span className="col-span-2 w-fit">
                <Badge tone="muted">Popular picks</Badge>
              </span>
            )}
            {recs?.mode === "mixed" && (
              <span className="col-span-2 w-fit">
                <Badge tone="muted">Personalized + popular</Badge>
              </span>
            )}
            <Button
              size="sm"
              variant={selectMode ? "default" : "outline"}
              className="min-h-9 w-full sm:w-auto"
              aria-pressed={selectMode}
              onClick={onToggleSelectMode}
              disabled={!visibleRecs.length && !selectedKeys.size}
            >
              <CheckSquare className="h-3.5 w-3.5 shrink-0" />
              {selectMode ? "Done selecting" : "Select galleries"}
            </Button>
            {feedbackQuery.data && (
              <React.Suspense fallback={null}>
                <RecommendationFeedbackManager
                  feedback={feedbackQuery.data}
                  pending={busy}
                  onAction={(request) => void updateFeedback(request)}
                />
              </React.Suspense>
            )}
            <Button
              size="sm"
              variant="outline"
              className="min-h-9 w-full sm:w-auto"
              onClick={() => void doRefreshRecs()}
              disabled={busy || saving}
              title="Get a fresh selection of recommendations"
            >
              <RotateCcw
                className={cn(
                  "h-3.5 w-3.5 shrink-0",
                  recsRefreshing && "animate-spin"
                )}
              />{" "}
              {recsRefreshing ? "Refreshing…" : "Refresh picks"}
            </Button>
          </div>
        </div>
        {recs?.degradedReason === "same-day-pool-exhausted" && (
          <p className="text-xs text-muted">
            You’ve seen all of today’s fresh picks. Some earlier recommendations
            may appear again.
          </p>
        )}
        {recs?.degradedReason === "insufficient-eligible" && (
          <p className="text-xs text-muted">
            Only {recs.items.length} picks are available with your current
            preferences and exclusions.
          </p>
        )}
        {recs &&
          (recs.profile.artists.length > 0 ||
            recs.profile.tags.length > 0 ||
            (recs.profile.series?.length ?? 0) > 0) && (
            <Disclosure
              label="What shapes these picks"
              className="border-t border-border pt-2"
              summaryClassName="px-0 text-xs"
            >
              <div className="flex flex-col gap-2 pt-2">
                {[
                  { label: "Artists", values: recs.profile.artists },
                  { label: "Tags", values: recs.profile.tags },
                  { label: "Series", values: recs.profile.series ?? [] },
                ]
                  .filter((group) => group.values.length > 0)
                  .map((group) => (
                    <div
                      key={group.label}
                      className="flex min-w-0 flex-wrap items-center gap-1.5"
                    >
                      <span className="mr-1 text-xs text-muted">
                        {group.label}
                      </span>
                      {group.values.map((value) => (
                        <span
                          key={value}
                          className="max-w-full truncate rounded-full bg-surface-2 px-2 py-0.5 text-xs text-muted"
                          title={value}
                        >
                          {value}
                        </span>
                      ))}
                    </div>
                  ))}
              </div>
            </Disclosure>
          )}
      </Card>

      {feedbackQuery.error && (
        <ErrorState
          title="Could not load recommendation feedback"
          description={feedbackQuery.error.message}
          onRetry={() => void feedbackQuery.refetch()}
        />
      )}
      <p className="sr-only" role="status">
        {dismissedGalleries.length > 0
          ? `${dismissedGalleries.length} dismissed galleries. Expand Dismissed galleries to undo.`
          : ""}
      </p>
      {dismissedGalleries.length > 0 && (
        <Disclosure
          label={
            <>
              Dismissed galleries{" "}
              <Badge tone="muted">{dismissedGalleries.length}</Badge>
            </>
          }
          className="rounded-lg border border-border bg-surface"
          summaryClassName="p-3"
        >
          <ul className="max-h-64 overflow-y-auto border-t border-border px-3">
            {dismissedGalleries.map((item) => (
              <li
                key={`${item.source}:${item.galleryId}`}
                className="flex items-center justify-between gap-3 border-b border-border py-2 last:border-b-0"
              >
                <p
                  className="min-w-0 flex-1 truncate text-sm"
                  title={item.title}
                >
                  {item.title}
                </p>
                <Button
                  size="sm"
                  variant="ghost"
                  className="shrink-0"
                  onClick={() => void undoDismissGallery(item)}
                  disabled={
                    recsRefreshing ||
                    pendingKeys.has(`${item.source}:${item.galleryId}`)
                  }
                  aria-label={`Undo dismissal of ${item.title}`}
                >
                  {pendingKeys.has(`${item.source}:${item.galleryId}`) ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <RotateCcw className="h-3.5 w-3.5" />
                  )}{" "}
                  Undo
                </Button>
              </li>
            ))}
          </ul>
        </Disclosure>
      )}

      {recsFailed ? (
        <ErrorState
          title="Recommendations failed"
          description={
            recsError instanceof Error ? recsError.message : String(recsError)
          }
          onRetry={() => void refetchRecs()}
        />
      ) : !recs && recsLoading ? (
        <div
          role="status"
          className="flex items-start justify-center gap-2 px-4 py-12 text-sm text-muted"
        >
          <Spinner />
          <span className="max-w-sm">
            Building your picks — the first pass of the day can take a minute…
          </span>
        </div>
      ) : visibleRecs.length > 0 ? (
        <>
          {showSelection && <GallerySelectionBar {...selectionActions} />}
          <div className={GALLERY_GRID}>
            {visibleRecs.map((item, index) => (
              <GalleryCard
                key={item.source + item.galleryId}
                {...gridCardProps(grid, item, index)}
                display="recommendation"
                reasons={item.reasons}
                feedback={{
                  pending:
                    busy || pendingKeys.has(`${item.source}:${item.galleryId}`),
                  onOpen: setFeedbackItem,
                }}
              />
            ))}
          </div>
        </>
      ) : (
        <EmptyState
          icon={<Sparkles className="h-8 w-8" />}
          title="No picks available"
          description="Nothing eligible came back. Refresh the picks, or include another library above."
        />
      )}
    </div>
  );
}
