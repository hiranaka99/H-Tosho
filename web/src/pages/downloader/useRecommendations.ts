import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { DismissReason } from "../../../../server/src/contracts/recommendationFeedback";
import type { DoujinSearchResult } from "../../lib/api/doujin";
import {
  dismissGallery,
  recommendationFeedback,
  recommendationLibraries,
  recommendationSettings,
  refreshRecommendations,
  saveRecommendationFeedback,
  saveRecommendationSettings,
  type FeedbackRequest,
  type RecommendationFeedback,
  type RecommendationItem,
  type RecommendationSet,
  type RecommendationSettings,
  undoDismissGallery as undoDismissGalleryRequest,
} from "../../lib/api/recommendations";
import { withFeedback, withoutMuted } from "../../lib/recommendationFeedback";
import { queryKeys } from "../../lib/queryKeys";
import { recommendationQuery } from "../../lib/recommendationQuery";
import { toast } from "../../lib/toast";
import type { DownloaderTab } from "./state";
import { galleryKey } from "./ownership";
import { invalidateLibraryMatches } from "./useLibraryMatches";
import { usePendingSet } from "../../lib/usePendingSet";
import {
  useLayeredWrites,
  useRecommendationWrites,
  withoutRecommendation,
  withRestoredRecommendation,
} from "./recommendationWrites";

/** One empty list, so pages memoized on the picks keep it while none are loaded. */
const EMPTY_RECS: RecommendationItem[] = [];
const SETTINGS_KEY = ["recommendation-settings"] as const;
const FEEDBACK_KEY = ["recommendation-feedback"] as const;

export function useRecommendations(tab: DownloaderTab) {
  const qc = useQueryClient();
  const {
    data: recs,
    isFetching: recsLoading,
    isError: recsFailed,
    error: recsError,
    refetch: refetchRecs,
  } = useQuery({
    ...recommendationQuery,
    // App owns the initial load. This observer only reads the shared snapshot;
    // a failed first load retries only when the user chooses Retry.
    enabled: false,
  });
  const [recsRefreshing, setRecsRefreshing] = React.useState(false);
  const doRefreshRecs = React.useCallback(async () => {
    setRecsRefreshing(true);
    try {
      const refreshed = await refreshRecommendations();
      qc.setQueryData(["recommendations"], refreshed);
      toast({ tone: "success", title: "Fresh picks ready" });
    } catch (e) {
      toast({
        tone: "danger",
        title: "Could not refresh recommendations",
        description: e instanceof Error ? e.message : String(e),
      });
    } finally {
      setRecsRefreshing(false);
    }
  }, [qc]);

  const ownedKeys = React.useMemo(() => new Set(recs?.ownedKeys ?? []), [recs]);
  const visibleRecs = recs?.items ?? EMPTY_RECS;
  const [dismissedGalleries, setDismissedGalleries] = React.useState<
    DoujinSearchResult[]
  >([]);
  // Each card is pending only while a request about its own gallery is in flight.
  const { pendingKeys, write } = useRecommendationWrites();
  const [feedbackItem, setFeedbackItem] =
    React.useState<DoujinSearchResult | null>(null);
  const feedbackQuery = useQuery({
    queryKey: FEEDBACK_KEY,
    queryFn: recommendationFeedback,
    enabled: tab === "recommend" || feedbackItem !== null,
  });
  const writeFeedback = useLayeredWrites<RecommendationFeedback>(FEEDBACK_KEY);
  const updateFeedback = React.useCallback(
    async (request: FeedbackRequest) => {
      const key = galleryKey(request);
      // Liking saves the gallery itself, so find it among the picks or the
      // gallery whose dialog is open.
      const gallery =
        qc
          .getQueryData<RecommendationSet>(recommendationQuery.queryKey)
          ?.items.find((item) => galleryKey(item) === key) ??
        (feedbackItem && galleryKey(feedbackItem) === key
          ? feedbackItem
          : undefined);
      // The choice shows and the dialog closes now; the server's answer
      // reconciles the feedback and the picks.
      setFeedbackItem(null);
      try {
        await writeFeedback({
          optimistic: (feedback) => withFeedback(feedback, request, gallery),
          request: () =>
            write({
              key,
              optimistic: (set) => withoutMuted(set, request),
              request: () => saveRecommendationFeedback(request),
              picks: (saved) => saved.recommendations,
            }),
          saved: (saved) => saved.feedback,
        });
        const title = {
          like: "More like this saved",
          unlike: "Preference removed",
          "mute-artist": "Artist muted",
          "unmute-artist": "Artist unmuted",
          "mute-tag": "Tag muted",
          "unmute-tag": "Tag unmuted",
        }[request.action];
        toast({
          tone: "success",
          title,
          description:
            request.action === "like" || request.action === "unlike"
              ? "Refresh picks to use your updated preferences."
              : undefined,
        });
      } catch (error) {
        toast({
          tone: "danger",
          title: "Could not save recommendation feedback",
          description: error instanceof Error ? error.message : String(error),
        });
      }
    },
    [qc, write, writeFeedback, feedbackItem]
  );
  const doDismissGallery = React.useCallback(
    async (
      item: DoujinSearchResult,
      reason: DismissReason,
      archivePath?: string
    ) => {
      const key = galleryKey(item);
      const withoutItem = <T extends DoujinSearchResult>(galleries: T[]) =>
        galleries.filter((gallery) => galleryKey(gallery) !== key);
      // Hide the card and close the dialog now; the replacement pick arrives
      // with the response.
      setDismissedGalleries((current) => [...withoutItem(current), item]);
      setFeedbackItem(null);
      try {
        const { closestCopy, linkedArchive } = await write({
          key,
          optimistic: (set) => withoutRecommendation(set, key),
          request: () =>
            dismissGallery({
              source: item.source,
              galleryId: item.galleryId,
              reason,
              ...(archivePath ? { archivePath } : {}),
            }),
          picks: (replacement) => replacement,
        });
        if (linkedArchive || archivePath) invalidateLibraryMatches([key]);
        // Hiding a card says enough, but a linked archive or missed copy is worth naming.
        if (reason === "owned")
          toast({
            tone: "success",
            title: linkedArchive
              ? "Linked to your library"
              : "Hidden from picks",
            description: linkedArchive
              ? `Linked to “${linkedArchive.fileName}”. It will show as In library in search.`
              : closestCopy
                ? `Closest match in your library: “${closestCopy}”`
                : "H-Tosho found no similar title by this artist in your library.",
          });
      } catch (e) {
        setDismissedGalleries(withoutItem);
        toast({
          tone: "danger",
          title: "Could not dismiss gallery",
          description: e instanceof Error ? e.message : String(e),
        });
      }
    },
    [write]
  );
  const undoDismissGallery = React.useCallback(
    async (item: DoujinSearchResult) => {
      const key = galleryKey(item);
      // Put the card back now; the server confirms where it goes.
      setDismissedGalleries((current) =>
        current.filter((gallery) => galleryKey(gallery) !== key)
      );
      try {
        await write({
          key,
          optimistic: (set) => withRestoredRecommendation(set, item),
          request: () =>
            undoDismissGalleryRequest({
              source: item.source,
              galleryId: item.galleryId,
            }),
          picks: (replacement) => replacement,
        });
        invalidateLibraryMatches([key]);
        toast({
          tone: "success",
          title: "Dismissal undone",
          description: "This gallery can be recommended again.",
        });
      } catch (e) {
        setDismissedGalleries((current) =>
          current.some((gallery) => galleryKey(gallery) === key)
            ? current
            : [...current, item]
        );
        toast({
          tone: "danger",
          title: "Could not undo dismissal",
          description: e instanceof Error ? e.message : String(e),
        });
      }
    },
    [write]
  );

  // Which Kavita libraries feed the recommendation profile (per-library opt-out).
  const { data: recLibs } = useQuery({
    queryKey: queryKeys.recommendationLibraries(),
    queryFn: recommendationLibraries,
    enabled: tab === "recommend",
  });
  const { data: recSettings } = useQuery({
    queryKey: SETTINGS_KEY,
    queryFn: recommendationSettings,
    enabled: tab === "recommend",
  });
  // Only the library being saved shows as pending; the saved settings the
  // server returns go straight into the cache.
  const [recLibraryPendingIds, markLibraryPending] = usePendingSet<number>();
  const writeSettings = useLayeredWrites<RecommendationSettings>(SETTINGS_KEY);
  const toggleRecLibrary = React.useCallback(
    async (lib: { id: number; name: string }) => {
      const flip = (settings: RecommendationSettings) => ({
        ...settings,
        excludedLibraryIds: settings.excludedLibraryIds.includes(lib.id)
          ? settings.excludedLibraryIds.filter((id) => id !== lib.id)
          : [...settings.excludedLibraryIds, lib.id],
      });
      const excluding = !qc
        .getQueryData<RecommendationSettings>(SETTINGS_KEY)
        ?.excludedLibraryIds.includes(lib.id);
      markLibraryPending(lib.id, true);
      try {
        await writeSettings({
          optimistic: flip,
          // The cache already shows this change and any still in flight.
          request: () =>
            saveRecommendationSettings({
              excludedLibraryIds:
                qc.getQueryData<RecommendationSettings>(SETTINGS_KEY)
                  ?.excludedLibraryIds ?? [],
            }),
          saved: (settings) => settings,
        });
        toast({
          tone: "success",
          title: `“${lib.name}” ${excluding ? "excluded from" : "added to"} recommendations`,
          description:
            "This applies to your next daily picks or when you choose Refresh picks.",
        });
      } catch (e) {
        toast({
          tone: "danger",
          title: "Could not update libraries",
          description: e instanceof Error ? e.message : String(e),
        });
      } finally {
        markLibraryPending(lib.id, false);
      }
    },
    [qc, writeSettings, markLibraryPending]
  );

  return React.useMemo(
    () => ({
      recs,
      recsLoading,
      recsFailed,
      recsError,
      refetchRecs,
      recsRefreshing,
      doRefreshRecs,
      ownedKeys,
      visibleRecs,
      dismissedGalleries,
      pendingKeys,
      feedbackItem,
      setFeedbackItem,
      feedbackQuery: {
        data: feedbackQuery.data,
        error: feedbackQuery.error,
        refetch: feedbackQuery.refetch,
      },
      updateFeedback,
      doDismissGallery,
      undoDismissGallery,
      recLibs,
      recSettings,
      recLibraryPendingIds,
      toggleRecLibrary,
    }),
    [
      recs,
      recsLoading,
      recsFailed,
      recsError,
      refetchRecs,
      recsRefreshing,
      doRefreshRecs,
      ownedKeys,
      visibleRecs,
      dismissedGalleries,
      pendingKeys,
      feedbackItem,
      setFeedbackItem,
      feedbackQuery.data,
      feedbackQuery.error,
      feedbackQuery.refetch,
      updateFeedback,
      doDismissGallery,
      undoDismissGallery,
      recLibs,
      recSettings,
      recLibraryPendingIds,
      toggleRecLibrary,
    ]
  );
}

export type RecommendationsValue = ReturnType<typeof useRecommendations>;
