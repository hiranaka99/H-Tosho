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
 * still change) is held, so entering and leaving an idle list re-render nothing;
 * a list that becomes holdable under the pointer holds the rows as last shown.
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
  // Tracked apart from `held`, which an idle list never sets.
  const pointerInside = React.useRef(false);
  const lastShown = React.useRef(shown);
  React.useLayoutEffect(() => {
    if (holdable && !held && pointerInside.current)
      // oxlint-disable-next-line react/set-state-in-effect -- the pointer position lives in a ref that render must not read; a layout effect holds the rows before they paint
      setHeld(lastShown.current.map(key));
  }, [holdable, held, key]);
  // After the effect above, so it still sees the rows painted before this render.
  React.useLayoutEffect(() => {
    lastShown.current = shown;
  }, [shown]);
  return {
    items: shown,
    onPointerEnter: (event: React.PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      pointerInside.current = true;
      if (holdable) setHeld(shown.map(key));
    },
    onPointerLeave: () => {
      pointerInside.current = false;
      if (held) setHeld(null);
    },
  };
}
