import * as React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  api,
  type DoujinSearchResult,
  type FeedbackRequest,
  type RecommendationItem,
} from "../../lib/api";
import { queryKeys } from "../../lib/queryKeys";
import { recommendationQuery } from "../../lib/recommendationQuery";
import { toast } from "../../lib/toast";
import type { DownloaderTab } from "./state";
import { galleryKey } from "./ownership";
import {
  useRecommendationWrites,
  withoutRecommendation,
  withRestoredRecommendation,
} from "./recommendationWrites";

/** One empty list, so pages memoized on the picks keep it while none are loaded. */
const EMPTY_RECS: RecommendationItem[] = [];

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
  async function doRefreshRecs() {
    setRecsRefreshing(true);
    try {
      const refreshed = await api.refreshRecommendations();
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
  }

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
    queryKey: ["recommendation-feedback"],
    queryFn: api.recommendationFeedback,
    enabled: tab === "recommend" || feedbackItem !== null,
  });
  const updateFeedback = React.useCallback(
    async (request: FeedbackRequest) => {
      try {
        const result = await write({
          key: galleryKey(request),
          request: () => api.saveRecommendationFeedback(request),
          picks: (saved) => saved.recommendations,
        });
        qc.setQueryData(["recommendation-feedback"], result.feedback);
        setFeedbackItem(null);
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
    [qc, write]
  );
  const doDismissGallery = React.useCallback(
    async (item: DoujinSearchResult) => {
      const key = galleryKey(item);
      const withoutItem = <T extends DoujinSearchResult>(galleries: T[]) =>
        galleries.filter((gallery) => galleryKey(gallery) !== key);
      // Hide the card and close the dialog now; the replacement pick arrives
      // with the response.
      setDismissedGalleries((current) => [...withoutItem(current), item]);
      setFeedbackItem(null);
      try {
        await write({
          key,
          optimistic: (set) => withoutRecommendation(set, key),
          request: () =>
            api.dismissGallery({
              source: item.source,
              galleryId: item.galleryId,
            }),
          picks: (replacement) => replacement,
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
            api.undoDismissGallery({
              source: item.source,
              galleryId: item.galleryId,
            }),
          picks: (replacement) => replacement,
        });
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
    queryFn: api.recommendationLibraries,
    enabled: tab === "recommend",
  });
  const { data: recSettings, refetch: refetchRecSettings } = useQuery({
    queryKey: ["recommendation-settings"],
    queryFn: api.recommendationSettings,
    enabled: tab === "recommend",
  });
  const [recLibraryPending, setRecLibraryPending] = React.useState<
    number | null
  >(null);
  async function toggleRecLibrary(lib: { id: number; name: string }) {
    setRecLibraryPending(lib.id);
    const excluded = new Set(recSettings?.excludedLibraryIds ?? []);
    if (excluded.has(lib.id)) excluded.delete(lib.id);
    else excluded.add(lib.id);
    try {
      await api.saveRecommendationSettings({
        excludedLibraryIds: [...excluded],
      });
      await refetchRecSettings();
      toast({
        tone: "success",
        title: `“${lib.name}” ${excluded.has(lib.id) ? "excluded from" : "added to"} recommendations`,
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
      setRecLibraryPending(null);
    }
  }

  return {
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
    feedbackQuery,
    updateFeedback,
    doDismissGallery,
    undoDismissGallery,
    recLibs,
    recSettings,
    recLibraryPending,
    toggleRecLibrary,
  };
}

export type RecommendationsValue = ReturnType<typeof useRecommendations>;
