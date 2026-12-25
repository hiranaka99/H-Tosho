import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { jobs } from "./api/jobs";
import { createSettleTracker, type SettleTracker } from "./settleTracker";

const SettleTrackerContext = React.createContext<SettleTracker | null>(null);

/**
 * Mounts the app's one Settle tracker, which polls the Task list for as long
 * as the signed-in app is open, whichever page or sidebar state is showing.
 */
export function SettleTrackerProvider({
  children,
}: {
  children: React.ReactNode;
}) {
  const qc = useQueryClient();
  const [tracker] = React.useState(() => createSettleTracker(qc, jobs));
  React.useEffect(() => {
    if (window.location.pathname === "/jobs") return tracker.start();
    // Leave the first connections to the landing route. Other pages and the
    // sidebar subscribe to the cache without starting their own requests.
    let stop: (() => void) | undefined;
    const timer = window.setTimeout(() => {
      stop = tracker.start();
    }, 150);
    return () => {
      window.clearTimeout(timer);
      stop?.();
    };
  }, [tracker]);
  return (
    <SettleTrackerContext.Provider value={tracker}>
      {children}
    </SettleTrackerContext.Provider>
  );
}

export function useSettleTracker(): SettleTracker {
  const tracker = React.useContext(SettleTrackerContext);
  if (!tracker)
    throw new Error(
      "useSettleTracker must be used within a SettleTrackerProvider"
    );
  return tracker;
}

/** Tasks that have settled while the data they made stale is still being refetched. */
export function useSettlingTasks(): ReadonlySet<number> {
  const tracker = useSettleTracker();
  return React.useSyncExternalStore(tracker.subscribe, tracker.settling);
}
