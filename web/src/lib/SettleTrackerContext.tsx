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
  React.useEffect(() => tracker.start(), [tracker]);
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

/**
 * Whether Task `id` has settled and the data it made stale has been refetched.
 * False for no Task.
 */
export function useTaskFresh(id: number | null | undefined): boolean {
  const tracker = useSettleTracker();
  return React.useSyncExternalStore(tracker.subscribe, () =>
    id == null ? false : tracker.isFresh(id)
  );
}
