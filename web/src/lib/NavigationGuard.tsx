import * as React from "react";
import { useBlocker } from "react-router";
import { lazyDialog } from "./lazyPart";
import { useSettingsNavigation } from "./SettingsDrafts";

const NavigationGuardDialog = lazyDialog(
  () => import("./NavigationGuardDialog"),
  ({ blocker }) => (blocker.state === "blocked" ? () => blocker.reset() : null)
);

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

export function NavigationGuard() {
  const drafts = useSettingsNavigation();
  const blocker = useBlocker(
    React.useCallback(
      ({ currentLocation, nextLocation }) =>
        drafts.dirty &&
        currentLocation.pathname === "/settings" &&
        nextLocation.pathname !== "/settings",
      [drafts.dirty]
    )
  );
  useBeforeUnload(drafts.dirty);
  // Mount the dialog once navigation is first blocked, then keep it mounted so it can animate closed.
  const [needed, setNeeded] = React.useState(false);
  if (blocker.state === "blocked" && !needed) setNeeded(true);
  if (!needed) return null;
  return (
    <React.Suspense fallback={null}>
      <NavigationGuardDialog blocker={blocker} drafts={drafts} />
    </React.Suspense>
  );
}
