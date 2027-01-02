import * as React from "react";

/**
 * Attach a `beforeunload` confirmation only while `active` is true, so pages
 * stay eligible for the browser back/forward cache when there is nothing unsaved.
 */
export function useBeforeUnload(active: boolean) {
  React.useEffect(() => {
    if (!active) return undefined;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [active]);
}
