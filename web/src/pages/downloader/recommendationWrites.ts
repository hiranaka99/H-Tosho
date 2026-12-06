import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import type {
  DoujinSearchResult,
  RecommendationItem,
  RecommendationSet,
} from "../../lib/api";
import { recommendationQuery } from "../../lib/recommendationQuery";
import { galleryKey } from "./ownership";

/** The picks once a dismissal is saved: the card is gone, its replacement comes from the server. */
export function withoutRecommendation(
  set: RecommendationSet,
  key: string
): RecommendationSet {
  return {
    ...set,
    items: set.items.filter((item) => galleryKey(item) !== key),
    dismissedKeys: set.dismissedKeys.includes(key)
      ? set.dismissedKeys
      : [...set.dismissedKeys, key],
  };
}

/**
 * The picks once a dismissal is undone: the server puts the gallery back first
 * and keeps the panel's size, so the last pick makes room for it.
 */
export function withRestoredRecommendation(
  set: RecommendationSet,
  item: DoujinSearchResult
): RecommendationSet {
  const key = galleryKey(item);
  const rest = set.items.filter((pick) => galleryKey(pick) !== key);
  const restored: RecommendationItem = {
    ...item,
    reasons: (item as Partial<RecommendationItem>).reasons ?? [],
  };
  return {
    ...set,
    items: [restored, ...rest].slice(0, Math.max(set.items.length, 1)),
    dismissedKeys: set.dismissedKeys.filter((dismissed) => dismissed !== key),
  };
}

interface RecommendationWrite<T> {
  /** The gallery the request acts on; its card shows as pending until it settles. */
  key: string;
  /** How the picks look while the request is in flight. */
  optimistic?: (set: RecommendationSet) => RecommendationSet;
  request: () => Promise<T>;
  /** The picks the server answered with. */
  picks: (result: T) => RecommendationSet;
}

const NO_KEYS: ReadonlySet<string> = new Set();
const KEY = recommendationQuery.queryKey;

/**
 * Writes to the shared recommendation picks that can overlap. Each in-flight
 * write keeps its optimistic change; a response replaces the server's picks
 * and the changes still in flight are laid over them again, so an earlier
 * response never brings back a card that a later write is hiding. The server
 * answers writes in order, so a response older than one already applied is
 * ignored. A failed write drops only its own change.
 */
export function useRecommendationWrites() {
  const qc = useQueryClient();
  const [pendingKeys, setPendingKeys] =
    React.useState<ReadonlySet<string>>(NO_KEYS);
  const state = React.useRef({
    issued: 0,
    applied: 0,
    /** The server's picks under the changes in flight. */
    base: undefined as RecommendationSet | undefined,
    changes: new Map<number, (set: RecommendationSet) => RecommendationSet>(),
  });

  const markPending = React.useCallback((key: string, pending: boolean) => {
    setPendingKeys((current) => {
      if (current.has(key) === pending) return current;
      const next = new Set(current);
      if (pending) next.add(key);
      else next.delete(key);
      return next.size ? next : NO_KEYS;
    });
  }, []);

  const write = React.useCallback(
    async <T>({
      key,
      optimistic,
      request,
      picks,
    }: RecommendationWrite<T>): Promise<T> => {
      const writes = state.current;
      const show = () => {
        if (!writes.base) return;
        let shown = writes.base;
        for (const change of writes.changes.values()) shown = change(shown);
        qc.setQueryData(KEY, shown);
      };
      if (writes.changes.size === 0)
        writes.base = qc.getQueryData<RecommendationSet>(KEY);
      const seq = ++writes.issued;
      writes.changes.set(seq, optimistic ?? ((set) => set));
      markPending(key, true);
      show();
      try {
        const result = await request();
        writes.changes.delete(seq);
        if (seq > writes.applied) {
          writes.applied = seq;
          writes.base = picks(result);
        }
        show();
        return result;
      } catch (error) {
        writes.changes.delete(seq);
        show();
        throw error;
      } finally {
        markPending(key, false);
      }
    },
    [qc, markPending]
  );

  return { pendingKeys, write };
}
