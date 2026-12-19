import { useMutation, useQueryClient } from "@tanstack/react-query";
import { startBetterEditionSearch } from "./api/betterEditions";
import { queryKeys } from "./queryKeys";
import { toast } from "./toast";

/** Discover's Better editions tab, where a Better Edition Search's finds are listed. */
export const BETTER_EDITIONS_TAB = "/downloader?tab=better-editions";

/**
 * Start a Better Edition Search for libraries or for one series. A second
 * search is refused while one is queued or running; the server's reason is
 * shown as it is. `onStarted` runs once the Task is queued. The mutation stays
 * pending until the Task list and the tab's search status show the search, so
 * a caller can keep its button disabled until then. The finds and Home's count
 * are left alone: nothing new is stored until the Task settles, and the Settle
 * tracker refreshes them then.
 */
export function useStartBetterEditionSearch(onStarted?: () => void) {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: startBetterEditionSearch,
    onSuccess: async () => {
      onStarted?.();
      await Promise.all([
        qc.invalidateQueries({ queryKey: queryKeys.jobs() }),
        qc.invalidateQueries({ queryKey: queryKeys.betterEditions("search") }),
      ]);
    },
    onError: (e) => {
      // A refusal means a search is active after all: show it.
      void qc.invalidateQueries({
        queryKey: queryKeys.betterEditions("search"),
      });
      toast({
        tone: "danger",
        title: "Could not start the Better Edition Search",
        description: e instanceof Error ? e.message : String(e),
      });
    },
  });
}
