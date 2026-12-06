import * as React from "react";
import { useQueryClient, type QueryKey } from "@tanstack/react-query";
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

interface LayeredWrite<V, T> {
  /** How the cached value looks while the request is in flight. */
  optimistic?: (value: V) => V;
  request: () => Promise<T>;
  /** The value the server answered with. */
  saved: (result: T) => V;
}

/**
 * Overlapping optimistic writes to one cached query. Each in-flight write
 * keeps its optimistic change; a response replaces the server's value and the
 * changes still in flight are laid over it again, so an earlier response
 * never undoes a change a later write is still showing. The server answers
 * writes in order, so a response older than one already applied is ignored.
 * A failed write drops only its own change.
 */
export function useLayeredWrites<V extends object>(queryKey: QueryKey) {
  const qc = useQueryClient();
  const state = React.useRef({
    issued: 0,
    applied: 0,
    /** The server's value under the changes in flight. */
    base: undefined as V | undefined,
    changes: new Map<number, (value: V) => V>(),
  });
  const key = React.useRef(queryKey);

  return React.useCallback(
    async <T>({ optimistic, request, saved }: LayeredWrite<V, T>) => {
      const writes = state.current;
      const show = () => {
        if (writes.base === undefined) return;
        let shown = writes.base;
        for (const change of writes.changes.values()) shown = change(shown);
        qc.setQueryData(key.current, shown);
      };
      if (writes.changes.size === 0)
        writes.base = qc.getQueryData<V>(key.current);
      const seq = ++writes.issued;
      writes.changes.set(seq, optimistic ?? ((value) => value));
      show();
      try {
        const result = await request();
        writes.changes.delete(seq);
        if (seq > writes.applied) {
          writes.applied = seq;
          writes.base = saved(result);
        }
        show();
        return result;
      } catch (error) {
        writes.changes.delete(seq);
        show();
        throw error;
      }
    },
    [qc]
  );
}

/** Keys of the things with a request in flight; one stable empty set when idle. */
export function usePendingSet<K>() {
  const [idle] = React.useState<ReadonlySet<K>>(() => new Set());
  const [pending, setPending] = React.useState(idle);
  const mark = React.useCallback(
    (key: K, isPending: boolean) => {
      setPending((current) => {
        if (current.has(key) === isPending) return current;
        const next = new Set(current);
        if (isPending) next.add(key);
        else next.delete(key);
        return next.size ? next : idle;
      });
    },
    [idle]
  );
  return [pending, mark] as const;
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

/**
 * Writes to the shared recommendation picks that can overlap (see
 * `useLayeredWrites`). The card a write acts on shows as pending until its
 * request settles.
 */
export function useRecommendationWrites() {
  const [pendingKeys, markPending] = usePendingSet<string>();
  const layered = useLayeredWrites<RecommendationSet>(
    recommendationQuery.queryKey
  );

  const write = React.useCallback(
    async <T>({
      key,
      optimistic,
      request,
      picks,
    }: RecommendationWrite<T>): Promise<T> => {
      markPending(key, true);
      try {
        return await layered({ optimistic, request, saved: picks });
      } finally {
        markPending(key, false);
      }
    },
    [layered, markPending]
  );

  return { pendingKeys, write };
}
