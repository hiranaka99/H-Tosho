import * as React from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type {
  BetterEditionFind,
  BetterEditionFindPage,
  BetterEditionFindView,
} from "../../../../server/src/contracts/betterEditionSearch";
import {
  dismissBetterEditionFinds,
  restoreBetterEditionFinds,
} from "../../lib/api/betterEditions";
import type { DoujinSearchResult } from "../../lib/api/doujin";
import { queryKeys } from "../../lib/queryKeys";
import { toast } from "../../lib/toast";
import { useStableCallback } from "../../lib/useStableCallback";

/** Where a find was listed: its page of a view and its position on that page. */
interface Place {
  page: unknown;
  index: number;
  find: BetterEditionFind;
}

/** A change to the lists on screen, made before the server answers and taken back if it refuses. */
interface Move {
  /** Changes the cached lists; false when there was nothing to change. */
  apply: () => boolean;
  /** Takes back what `apply` changed, and nothing else. */
  revert: () => void;
}

/** What a dismissal changes: both finds views and Home's count of waiting finds (not the search status). */
const FIND_SCOPES = ["waiting", "dismissed", "count"] as const;

const keyOf = (find: { source: string; galleryId: string }) =>
  `${find.source}:${find.galleryId}`;

/** What the waiting count gains when a find leaves (`-1`) or joins (`+1`) a view. */
const waitingDelta = (view: BetterEditionFindView, joins: boolean) =>
  (view === "waiting") === joins ? 1 : -1;

function adjustWaitingCount(qc: QueryClient, delta: number) {
  qc.setQueryData<{ count: number }>(
    queryKeys.betterEditions("count"),
    (current) => current && { count: Math.max(0, current.count + delta) }
  );
}

function cachedPages(qc: QueryClient, view: BetterEditionFindView) {
  return qc.getQueriesData<BetterEditionFindPage>({
    queryKey: queryKeys.betterEditions(view),
  });
}

/** Take a find off the cached pages of a view, lowering their totals; where it was, or null when no page listed it. */
function takeOut(
  qc: QueryClient,
  view: BetterEditionFindView,
  key: string
): Place | null {
  const pages = cachedPages(qc, view);
  let place: Place | null = null;
  for (const [queryKey, data] of pages) {
    const index = data?.items.findIndex((find) => keyOf(find) === key) ?? -1;
    const find = data?.items[index];
    if (find) place ??= { page: queryKey[2], index, find };
  }
  if (!place) return null;
  for (const [queryKey, data] of pages)
    if (data)
      qc.setQueryData<BetterEditionFindPage>(queryKey, {
        items: data.items.filter((find) => keyOf(find) !== key),
        total: Math.max(0, data.total - 1),
      });
  return place;
}

/** Return a find to its place in a view, raising the totals; false when it is listed there already. */
function putBack(
  qc: QueryClient,
  view: BetterEditionFindView,
  place: Place
): boolean {
  const key = keyOf(place.find);
  const pages = cachedPages(qc, view);
  if (pages.some(([, data]) => data?.items.some((find) => keyOf(find) === key)))
    return false;
  for (const [queryKey, data] of pages) {
    if (!data) continue;
    const items = [...data.items];
    if (queryKey[2] === place.page)
      items.splice(Math.min(place.index, items.length), 0, place.find);
    qc.setQueryData<BetterEditionFindPage>(queryKey, {
      items,
      total: data.total + 1,
    });
  }
  return true;
}

/**
 * Dismissing and restoring the finds of the Better editions tab. The card
 * leaves the page it is on at once, with the totals and Home's count of
 * waiting finds, keyboard focus moves off it, and a dismissal can be undone
 * straight away. A refused request puts back only its own find. Once no
 * request is left on its way, both lists and Home's count are read again from
 * the server (not the search status, which a dismissal does not change), so
 * the page fills up again from the next.
 *
 * Requests for the same find are sent one after the other, so an Undo made
 * while its dismissal is on its way reaches the server after it.
 *
 * `cards` is the list on screen. `rootRef` goes on the element that holds the
 * cards and the filter.
 */
export function useFindDismissal(cards: readonly { key: string }[]) {
  const qc = useQueryClient();
  /** Finds whose dismissal or restore is on its way. */
  const [changing, setChanging] = React.useState<ReadonlySet<string>>(
    () => new Set()
  );
  const rootRef = React.useRef<HTMLDivElement>(null);
  /** The find whose Dismiss or Restore was used, until its card has left the list. */
  const refocusAfter = React.useRef<{ key: string; index: number } | null>(
    null
  );
  /** The latest request for each find, which later ones for it wait on. */
  const latest = React.useRef(
    new Map<string, { dismissed: boolean; sent: Promise<unknown> }>()
  );
  /** How many requests are on their way; the lists are read again when none is left. */
  const inFlight = React.useRef(0);

  /** Leave a view: the card goes off its page. */
  const leave = (view: BetterEditionFindView, key: string) => {
    let place: Place | null = null;
    const move = {
      apply: () => {
        place = takeOut(qc, view, key);
        if (place) adjustWaitingCount(qc, waitingDelta(view, false));
        return place !== null;
      },
      revert: () => {
        if (place && putBack(qc, view, place))
          adjustWaitingCount(qc, waitingDelta(view, true));
      },
      place: () => place,
    };
    return move;
  };
  /** Return to a view: the card comes back where it was. */
  const returnTo = (view: BetterEditionFindView, place: Place | null): Move => {
    let returned = false;
    return {
      apply: () => {
        returned = place !== null && putBack(qc, view, place);
        if (returned) adjustWaitingCount(qc, waitingDelta(view, true));
        return returned;
      },
      revert: () => {
        if (returned && place && takeOut(qc, view, keyOf(place.find)))
          adjustWaitingCount(qc, waitingDelta(view, false));
      },
    };
  };

  const change = useStableCallback(
    async (
      item: DoujinSearchResult,
      dismissed: boolean,
      move: Move,
      afterApply?: () => void
    ) => {
      const key = keyOf(item);
      const previous = latest.current.get(key);
      if (previous?.dismissed === dismissed) return;
      const find = [{ source: item.source, galleryId: item.galleryId }];
      const sent = (previous?.sent ?? Promise.resolve())
        .catch(() => {})
        .then(() =>
          dismissed
            ? dismissBetterEditionFinds(find)
            : restoreBetterEditionFinds(find)
        );
      const entry = { dismissed, sent };
      latest.current.set(key, entry);
      inFlight.current += 1;
      setChanging((current) => new Set(current).add(key));
      try {
        // A read already on its way would put the card back when it lands.
        await qc.cancelQueries({
          queryKey: queryKeys.betterEditions(),
          predicate: (query) =>
            FIND_SCOPES.some((scope) => scope === query.queryKey[1]) &&
            query.state.data !== undefined,
        });
        move.apply();
        afterApply?.();
        try {
          await sent;
        } catch (error) {
          // A later request for the find (an Undo) has decided where it goes.
          if (latest.current.get(key) !== entry) return;
          move.revert();
          if (refocusAfter.current?.key === key) refocusAfter.current = null;
          toast({
            tone: "danger",
            title: dismissed
              ? "Could not dismiss the find"
              : "Could not restore the find",
            description: error instanceof Error ? error.message : String(error),
          });
        }
      } finally {
        if (latest.current.get(key) === entry) {
          latest.current.delete(key);
          setChanging(
            (current) => new Set([...current].filter((other) => other !== key))
          );
        }
        inFlight.current -= 1;
        // Read again only when every request is answered, so none of the
        // others' cards comes back in between.
        if (inFlight.current === 0)
          void Promise.all(
            FIND_SCOPES.map((scope) =>
              qc.invalidateQueries({
                queryKey: queryKeys.betterEditions(scope),
              })
            )
          );
      }
    }
  );

  /** Dismiss a find (`true`) or restore it (`false`); the shape a gallery card's review action calls. */
  const setDismissed = useStableCallback(
    (item: DoujinSearchResult, dismissed: boolean) => {
      const key = keyOf(item);
      const index = cards.findIndex((card) => card.key === key);
      if (index >= 0) refocusAfter.current = { key, index };
      const leaving = leave(dismissed ? "waiting" : "dismissed", key);
      void change(item, dismissed, leaving, () => {
        // Dismiss is one keystroke away from a mistake; every dismissal can be taken back.
        if (!dismissed) return;
        const place = leaving.place();
        toast({
          tone: "info",
          title: "Dismissed",
          description: `“${item.title}” moved to Dismissed.`,
          action: {
            label: "Undo",
            onClick: () => void change(item, false, returnTo("waiting", place)),
          },
        });
      });
    }
  );

  // The card that was acted on has left the list: keyboard focus goes to the
  // find that took its place, or to the filter when none is left.
  React.useLayoutEffect(() => {
    const pending = refocusAfter.current;
    if (!pending || cards.some((card) => card.key === pending.key)) return;
    refocusAfter.current = null;
    // Respect a user who has already moved focus somewhere else.
    if (document.activeElement && document.activeElement !== document.body)
      return;
    const actions = [
      ...(rootRef.current?.querySelectorAll<HTMLElement>(
        "[data-review-action]"
      ) ?? []),
    ];
    (
      actions[Math.min(pending.index, actions.length - 1)] ??
      rootRef.current?.querySelector<HTMLElement>(
        '[role="radio"][aria-checked="true"]'
      )
    )?.focus();
  }, [cards]);

  return { changing, setDismissed, rootRef };
}
