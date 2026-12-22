import * as React from "react";
import { useStableCallback } from "./useStableCallback";

/** A press is immediate. Hover and keyboard navigation must settle first. */
export function usePrefetchIntent<T>(prefetch?: (target: T) => void) {
  const timer = React.useRef<number | undefined>(undefined);
  const run = useStableCallback((target: T) => prefetch?.(target));
  const cancel = React.useCallback(() => {
    window.clearTimeout(timer.current);
    timer.current = undefined;
  }, []);
  React.useLayoutEffect(() => cancel, [cancel]);

  return (target: T) => {
    const schedule = () => {
      cancel();
      timer.current = window.setTimeout(() => run(target), 140);
    };
    return {
      onPointerEnter: schedule,
      onPointerLeave: cancel,
      onFocus: schedule,
      onBlur: cancel,
      onPointerDown: (event: React.PointerEvent) => {
        cancel();
        if (event.button === 0) run(target);
      },
    };
  };
}
