import * as React from "react";

const BATCH_SIZE = 50;

/** Limit rendered chips only. Bulk actions always use the complete selection. */
export function useShortlist<T>(items: readonly T[], initial = BATCH_SIZE) {
  const [limit, setLimit] = React.useState(initial);
  const expanded = limit > initial;
  if (expanded && items.length <= initial) setLimit(initial);

  return {
    visible: items.slice(0, limit),
    expanded,
    hasMore: items.length > limit,
    showMore: () =>
      setLimit(limit < BATCH_SIZE ? BATCH_SIZE : limit + BATCH_SIZE),
    collapse: () => setLimit(initial),
  };
}
