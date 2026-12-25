import * as React from "react";
import {
  useIsMutating,
  useMutation,
  useQueryClient,
  type QueryKey,
} from "@tanstack/react-query";
import { reviewWatchedGalleries } from "../../lib/api/following";
import {
  dismissMatchUpdate,
  rejectMatchCandidate,
  restoreMatchCandidate,
  type HomeMatches,
  type HomeUpdates,
  type MatchSuggestion,
  type MatchUpdate,
} from "../../lib/api/home";
import { queryKeys, HOME_FEED_LIMIT } from "../../lib/queryKeys";
import { toast, notifyError } from "../../lib/toast";
import type {
  WatchedGalleryFeed,
  WatchedNewGallery,
} from "../../../../server/src/contracts/following";
import {
  feedWith,
  feedWithout,
  seriesKey,
  itemsWith,
  itemsWithout,
  compareMatches,
  compareUpdates,
} from "./optimistic";
import { type RecentTriage } from "./parts";
import { keyOf as galleryKeyOf } from "../../../../server/src/contracts/doujinProviders/reference";

/** Every Home triage mutation's key starts with this. */
export const TRIAGE_KEY = ["home-triage"] as const;

interface TriageOptions<TData, TItem> {
  /** Names this triage's mutations: they reach the server in order, and only the last refetches. */
  scope: string;
  /** The cached list the items leave and rejoin. */
  queryKey: QueryKey;
  /** What to refetch once the server has the decision (default `queryKey`). */
  refetchKey?: QueryKey;
  keyOf: (item: TItem) => string;
  remove: (data: TData, items: readonly TItem[]) => TData;
  add: (data: TData, items: readonly TItem[]) => TData;
  /** Send the decision. */
  decide: (items: readonly TItem[]) => Promise<unknown>;
  /** Take it back. */
  undo: (items: readonly TItem[]) => Promise<unknown>;
  /** Shown as soon as the decision is made, with an Undo action. */
  decidedToast: (items: readonly TItem[], undo: () => void) => void;
  decideError: string;
}

/**
 * One kind of Home triage (reject a suggestion, dismiss an update or a find):
 * the item leaves its list on the next frame, without waiting for the server,
 * and joins the session's Undo strip. A failed request puts back exactly what
 * it changed and says why. Decisions and their Undos reach the server one at
 * a time, in the order they were made, and the list is refetched once the
 * last of them is answered, so an earlier reply never brings an item back.
 */
function useTriage<TData extends { items: TItem[] }, TItem>(
  options: TriageOptions<TData, TItem>
): RecentTriage<TItem> & { decide: (items: readonly TItem[]) => void } {
  const qc = useQueryClient();
  const [recent, setRecent] = React.useState<readonly TItem[]>([]);
  const { scope, queryKey, keyOf } = options;
  const mutationKey = [...TRIAGE_KEY, scope];
  const inOrder = { id: `home-triage-${scope}` };

  /**
   * Apply `change` to the items it would move: listed ones (`present`) or
   * missing ones. Returns those, so a failure can reverse exactly that.
   */
  const patch = async (
    items: readonly TItem[],
    present: boolean,
    change: (data: TData, items: readonly TItem[]) => TData
  ): Promise<readonly TItem[]> => {
    await qc.cancelQueries({ queryKey });
    const data = qc.getQueryData<TData>(queryKey);
    if (data === undefined) return [];
    const listed = new Set(data.items.map(keyOf));
    const moved = items.filter((item) => listed.has(keyOf(item)) === present);
    if (moved.length) qc.setQueryData<TData>(queryKey, change(data, moved));
    return moved;
  };
  const keysOf = (items: readonly TItem[]) => new Set(items.map(keyOf));
  const forget = (items: readonly TItem[]) => {
    const keys = keysOf(items);
    setRecent((current) => current.filter((entry) => !keys.has(keyOf(entry))));
  };
  const remember = (items: readonly TItem[]) => {
    const keys = keysOf(items);
    setRecent((current) => [
      ...current.filter((entry) => !keys.has(keyOf(entry))),
      ...items,
    ]);
  };
  const refetchWhenAnswered = () => {
    if (qc.isMutating({ mutationKey }) <= 1)
      void qc.invalidateQueries({
        queryKey: options.refetchKey ?? queryKey,
      });
  };

  const { mutate: restoreMutate } = useMutation({
    mutationKey: [...mutationKey, "restore"],
    scope: inOrder,
    mutationFn: options.undo,
    onMutate: (items: readonly TItem[]) => {
      forget(items);
      return patch(items, false, options.add);
    },
    onError: (error, items, moved) => {
      if (moved?.length)
        qc.setQueryData<TData>(
          queryKey,
          (data) => data && options.remove(data, moved)
        );
      remember(items);
      notifyError("Could not undo")(error);
    },
    onSettled: refetchWhenAnswered,
  });
  const restore = React.useCallback(
    (items: readonly TItem[]) => {
      if (items.length) restoreMutate(items);
    },
    [restoreMutate]
  );

  const { mutate: decideMutate } = useMutation({
    mutationKey,
    scope: inOrder,
    mutationFn: options.decide,
    onMutate: (items: readonly TItem[]) => {
      remember(items);
      options.decidedToast(items, () => restore(items));
      return patch(items, true, options.remove);
    },
    onError: (error, items, moved) => {
      if (moved?.length)
        qc.setQueryData<TData>(
          queryKey,
          (data) => data && options.add(data, moved)
        );
      forget(items);
      notifyError(options.decideError)(error);
    },
    onSettled: refetchWhenAnswered,
  });
  const decide = React.useCallback(
    (items: readonly TItem[]) => {
      if (items.length) decideMutate(items);
    },
    [decideMutate]
  );

  const restoring =
    useIsMutating({ mutationKey: [...mutationKey, "restore"] }) > 0;
  const clearRecent = React.useCallback(() => setRecent([]), []);
  // One identity per state, so memoized sections skip unrelated renders.
  return React.useMemo(
    () => ({ recent, restoring, restore, clearRecent, decide }),
    [recent, restoring, restore, clearRecent, decide]
  );
}

/** Not a match: hides the exact candidate shown, so a different one can still appear. */
export function useMatchTriage() {
  return useTriage<HomeMatches, MatchSuggestion>({
    scope: "matches",
    queryKey: queryKeys.homeMatches(),
    keyOf: seriesKey,
    remove: itemsWithout,
    add: (data, items) => itemsWith(data, items, compareMatches),
    decide: ([item]) => rejectMatchCandidate(item),
    undo: (items) =>
      Promise.all(items.map((item) => restoreMatchCandidate(item))),
    decidedToast: ([item], undo) =>
      toast({
        tone: "info",
        title: "Marked as not a match",
        description: `${item.name}: this candidate stays hidden. Different candidates can still appear.`,
        action: { label: "Undo", onClick: undo },
      }),
    decideError: "Could not save your decision",
  });
}

/** Dismiss a provider update: this provider state stays hidden, a later change shows again. */
export function useUpdateTriage() {
  return useTriage<HomeUpdates, MatchUpdate>({
    scope: "updates",
    queryKey: queryKeys.homeUpdates(),
    keyOf: seriesKey,
    remove: itemsWithout,
    add: (data, items) => itemsWith(data, items, compareUpdates),
    decide: ([item]) => dismissMatchUpdate(item.seriesId, true),
    undo: (items) =>
      Promise.all(
        items.map((item) => dismissMatchUpdate(item.seriesId, false))
      ),
    decidedToast: ([item], undo) =>
      toast({
        tone: "info",
        title: "Update dismissed",
        description: `${item.name}: this provider change stays hidden. A later change will show up again.`,
        action: { label: "Undo", onClick: undo },
      }),
    decideError: "Could not dismiss the update",
  });
}

const refs = (items: readonly WatchedNewGallery[]) =>
  items.map((item) => ({ source: item.source, galleryId: item.galleryId }));

/** Dismiss Following finds from the inbox; they stay in All finds. */
export function useFindTriage() {
  return useTriage<WatchedGalleryFeed, WatchedNewGallery>({
    scope: "finds",
    queryKey: queryKeys.watchedGalleryFeed("home"),
    // Following's own lists show the same finds.
    refetchKey: queryKeys.watchedGalleryFeed(),
    keyOf: galleryKeyOf,
    remove: feedWithout,
    add: (feed, items) => feedWith(feed, items, HOME_FEED_LIMIT),
    decide: (items) => reviewWatchedGalleries(refs(items), true),
    undo: (items) => reviewWatchedGalleries(refs(items), false),
    decidedToast: (items, undo) =>
      toast({
        tone: "info",
        title:
          items.length === 1 ? "Dismissed" : `${items.length} finds dismissed`,
        description:
          items.length === 1
            ? items[0].title
            : "They left the Following inbox and stay in All finds.",
        action: { label: "Undo", onClick: undo },
      }),
    decideError: "Could not dismiss",
  });
}
