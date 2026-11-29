import * as React from "react";

/**
 * Return the previous value while `same(previous, next)` holds, so memos and
 * memoized children keyed on it don't rerun for an equal replacement.
 */
export function useStableValue<T>(next: T, same: (a: T, b: T) => boolean): T {
  const [stable, setStable] = React.useState(next);
  const keep = stable === next || same(stable, next);
  if (!keep) setStable(next);
  return keep ? stable : next;
}
