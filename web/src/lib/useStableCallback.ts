import * as React from "react";

/**
 * A stable function identity that always runs the latest committed render's
 * closure, so memoized children skip unrelated renders. Call it from event
 * handlers, not during render.
 */
export function useStableCallback<A extends unknown[], R>(
  callback: (...args: A) => R
): (...args: A) => R {
  const latest = React.useRef(callback);
  React.useLayoutEffect(() => {
    latest.current = callback;
  });
  return React.useCallback((...args: A) => latest.current(...args), []);
}
