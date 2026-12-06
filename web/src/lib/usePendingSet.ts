import * as React from "react";

/**
 * Keys of the things with a request in flight; one stable empty set when idle.
 * `isPending` answers from the latest marks at once, so back-to-back clicks
 * see each other before the next render.
 */
export function usePendingSet<K>() {
  const [idle] = React.useState<ReadonlySet<K>>(() => new Set());
  const [pending, setPending] = React.useState(idle);
  const latest = React.useRef(new Set<K>());
  const mark = React.useCallback(
    (key: K, isPending: boolean) => {
      if (isPending) latest.current.add(key);
      else latest.current.delete(key);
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
  const isPending = React.useCallback((key: K) => latest.current.has(key), []);
  return [pending, mark, isPending] as const;
}
