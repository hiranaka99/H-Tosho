import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { api, type DoujinSearchResult } from "../../lib/api";
import { queryKeys } from "../../lib/queryKeys";
import { toast } from "../../lib/toast";
import { useStableCallback } from "../../lib/useStableCallback";

/**
 * Dismissing and restoring the finds of the Better editions tab. Either way
 * the find's card leaves the list it is in, so everything under
 * `queryKeys.betterEditions()` is refreshed (both lists, and Home's count of
 * waiting finds) and keyboard focus is moved off the card that went away.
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

  /** What Undo calls: the hook's own action, which is not yet defined where its notice is built. */
  const undo = React.useRef<(item: DoujinSearchResult) => void>(() => {});

  const change = useStableCallback(
    async (item: DoujinSearchResult, dismissed: boolean) => {
      const key = `${item.source}:${item.galleryId}`;
      if (changing.has(key)) return;
      setChanging((current) => new Set([...current, key]));
      const index = cards.findIndex((card) => card.key === key);
      if (index >= 0) refocusAfter.current = { key, index };
      try {
        const find = [{ source: item.source, galleryId: item.galleryId }];
        await (dismissed
          ? api.dismissBetterEditionFinds(find)
          : api.restoreBetterEditionFinds(find));
        await qc.invalidateQueries({ queryKey: queryKeys.betterEditions() });
        // Dismiss is one keystroke away from a mistake; every dismissal can be taken back.
        if (dismissed)
          toast({
            tone: "info",
            title: "Dismissed",
            description: `“${item.title}” moved to Dismissed.`,
            action: { label: "Undo", onClick: () => undo.current(item) },
          });
      } catch (error) {
        refocusAfter.current = null;
        toast({
          tone: "danger",
          title: dismissed
            ? "Could not dismiss the find"
            : "Could not restore the find",
          description: error instanceof Error ? error.message : String(error),
        });
      } finally {
        setChanging(
          (current) => new Set([...current].filter((entry) => entry !== key))
        );
      }
    }
  );
  /** Dismiss a find (`true`) or restore it (`false`); the shape a gallery card's review action calls. */
  const setDismissed = useStableCallback(
    (item: DoujinSearchResult, dismissed: boolean) =>
      void change(item, dismissed)
  );

  React.useEffect(() => {
    undo.current = (item) => setDismissed(item, false);
  }, [setDismissed]);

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
