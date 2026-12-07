import * as React from "react";

/** `items` in the order `held` lists their keys; keys it lacks follow, highest first. */
function holdOrder<T>(
  items: readonly T[],
  held: readonly number[],
  key: (item: T) => number
): readonly T[] {
  const position = new Map(held.map((id, index) => [id, index]));
  return items.toSorted(
    (a, b) =>
      (position.get(key(a)) ?? Infinity) - (position.get(key(b)) ?? Infinity) ||
      key(b) - key(a)
  );
}

/**
 * Keep a live list's rows in place while a mouse pointer is over it, so a row
 * never moves under the cursor. Only a `holdable` list (one whose order can
 * still change) is held, so entering and leaving an idle list re-render nothing.
 */
export function useHeldOrder<T>(
  items: readonly T[],
  key: (item: T) => number,
  holdable: boolean
) {
  const [held, setHeld] = React.useState<readonly number[] | null>(null);
  const shown = React.useMemo(
    () => (held ? holdOrder(items, held, key) : items),
    [items, held, key]
  );
  return {
    items: shown,
    onPointerEnter: (event: React.PointerEvent) => {
      if (holdable && event.pointerType === "mouse") setHeld(shown.map(key));
    },
    onPointerLeave: () => {
      if (held) setHeld(null);
    },
  };
}
