/**
 * Discover → For you: the daily recommendation picks, the libraries they are
 * drawn from, what shapes them, and dismissed galleries to undo. The Discover
 * page owns the recommendation state (it also feeds ownership, selection and
 * the feedback dialog); this tab renders it.
 */
import * as React from "react";
import {
  CheckCircle2,
  CheckSquare,
  Loader2,
  RotateCcw,
  Sparkles,
} from "lucide-react";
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
import { GalleryCard, PRIORITY_COVERS } from "./GalleryCard";
import type { RecommendationsValue } from "./useRecommendations";
import type { GalleryGridProps } from "./galleryGrid";

const RecommendationFeedbackManager = React.lazy(() =>
  import("../../components/RecommendationFeedback").then((m) => ({
    default: m.RecommendationFeedbackManager,
  }))
);

interface RecommendationsTabProps extends GalleryGridProps {
  recommendations: RecommendationsValue;
}

export function RecommendationsTab({
  recommendations,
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
}: RecommendationsTabProps) {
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
    recLibraryPending,
    toggleRecLibrary,
  } = recommendations;
  // A refresh replaces every pick, so it holds every card's actions; feedback
  // on one card holds only that card. Saved feedback can still change the
  // picks, so a refresh waits for it.
  const busy = recsRefreshing || recLibraryPending !== null || recsLoading;
  const feedbackSaving = pendingKeys.size > 0;
  return (
    <div className="flex flex-col gap-4">
      <Card className="flex min-w-0 flex-col gap-3 p-3 sm:p-4">
        <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
          {recLibs && recLibs.length > 0 && (
            <div
              role="group"
              aria-label="Libraries used for recommendations"
              className="flex min-w-0 flex-wrap items-center gap-2"
            >
              <span className="mr-1 text-xs font-medium text-muted">
                Include libraries
              </span>
              {recLibs.map((lib) => {
                const excluded = (
                  recSettings?.excludedLibraryIds ?? []
                ).includes(lib.id);
                return (
                  <Button
                    key={lib.id}
                    size="sm"
                    variant="outline"
                    aria-pressed={!excluded}
                    disabled={
                      !recSettings ||
                      recLibraryPending !== null ||
                      recsRefreshing ||
                      feedbackSaving ||
                      recsLoading
                    }
                    onClick={() => void toggleRecLibrary(lib)}
                    title={
                      excluded
                        ? `Include ${lib.name} in your recommendations`
                        : `Exclude ${lib.name} from your recommendations`
                    }
                    className={cn(
                      "min-h-9 max-lg:min-h-11 pointer-coarse:min-h-11 max-w-full",
                      excluded
                        ? "text-muted"
                        : "border-primary/40 bg-primary/10 text-primary hover:bg-primary/15"
                    )}
                  >
                    {recLibraryPending === lib.id ? (
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                    ) : (
                      <CheckCircle2
                        className={cn(
                          "h-3.5 w-3.5 shrink-0",
                          excluded && "opacity-0"
                        )}
                        aria-hidden="true"
                      />
                    )}
                    <span className="truncate">{lib.name}</span>
                  </Button>
                );
              })}
            </div>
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
              className="min-h-9 max-lg:min-h-11 pointer-coarse:min-h-11 w-full sm:w-auto"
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
                  pending={feedbackSaving || busy}
                  onAction={(request) => void updateFeedback(request)}
                />
              </React.Suspense>
            )}
            <Button
              size="sm"
              variant="outline"
              className="min-h-9 max-lg:min-h-11 pointer-coarse:min-h-11 w-full sm:w-auto"
              onClick={() => void doRefreshRecs()}
              disabled={busy || feedbackSaving}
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

      {feedbackQuery.isError && (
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
                  className="max-lg:min-h-11 pointer-coarse:min-h-11 shrink-0"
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
          <div className="grid grid-cols-1 gap-3 min-[420px]:grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 2xl:grid-cols-6">
            {visibleRecs.map((item, index) => (
              <div
                key={item.source + item.galleryId}
                className="flex flex-col gap-1 [&>article]:flex-1"
              >
                <GalleryCard
                  item={item}
                  priority={index < PRIORITY_COVERS}
                  onOpen={onOpen}
                  starting={startingKeys.has(
                    `${item.source}:${item.galleryId}`
                  )}
                  onDownload={onDownload}
                  downloadSetup={downloadStatus}
                  ownership={ownershipFor(item)}
                  selection={{
                    mode: selectMode ? "select" : "browse",
                    selected: selectedKeys.has(
                      `${item.source}:${item.galleryId}`
                    ),
                    onToggle: onToggleSelect,
                  }}
                  display="recommendation"
                  reasons={item.reasons}
                  feedback={{
                    pending:
                      busy ||
                      pendingKeys.has(`${item.source}:${item.galleryId}`),
                    onOpen: setFeedbackItem,
                  }}
                />
              </div>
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
