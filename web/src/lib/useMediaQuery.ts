import * as React from "react";

export function useMediaQuery(query: string): boolean {
  const subscribe = React.useCallback(
    (listener: () => void) => {
      const list = window.matchMedia(query);
      list.addEventListener("change", listener);
      return () => list.removeEventListener("change", listener);
    },
    [query]
  );
  const getSnapshot = () => window.matchMedia(query).matches;
  return React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}
