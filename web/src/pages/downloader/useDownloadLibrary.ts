import * as React from "react";
import {
  queryOptions,
  useQueries,
  type UseQueryResult,
} from "@tanstack/react-query";
import {
  downloadLibrary,
  type DownloadLibraryState,
} from "../../lib/api/downloads";
import { queryKeys } from "../../lib/queryKeys";

/** GET /downloads/library accepts at most this many IDs at a time. */
const LIBRARY_BATCH_SIZE = 200;

type LibraryState = DownloadLibraryState | null;

/** IDs have independent cache entries but share a request when read together. */
function createBatchLoader() {
  const pending: {
    id: number;
    resolve: (state: LibraryState) => void;
    reject: (error: unknown) => void;
  }[] = [];

  async function load(batch: typeof pending) {
    try {
      const states = await downloadLibrary(batch.map(({ id }) => id));
      for (const { id, resolve } of batch) resolve(states[id] ?? null);
    } catch (error) {
      for (const { reject } of batch) reject(error);
    }
  }

  return (id: number) =>
    new Promise<LibraryState>((resolve, reject) => {
      pending.push({ id, resolve, reject });
      if (pending.length !== 1) return;
      setTimeout(() => {
        const batch = pending.splice(0);
        for (let i = 0; i < batch.length; i += LIBRARY_BATCH_SIZE)
          void load(batch.slice(i, i + LIBRARY_BATCH_SIZE));
      }, 0);
    });
}

export function useDownloadLibrary(ids: readonly number[]) {
  const [load] = React.useState(createBatchLoader);
  const queries = React.useMemo(
    () =>
      ids.map((id) =>
        queryOptions({
          queryKey: queryKeys.downloadsLibrary(id),
          queryFn: () => load(id),
          // Keep even absent import states across history expansion and remounts.
          // The Settle tracker invalidates them when relevant data changes.
          staleTime: Infinity,
          gcTime: Infinity,
          refetchInterval: (query) =>
            query.state.data?.state === "importing" ? 4_000 : false,
        })
      ),
    [ids, load]
  );
  const combine = React.useCallback(
    (results: UseQueryResult<LibraryState>[]) => {
      const library: Partial<Record<number, DownloadLibraryState>> = {};
      for (const [index, id] of ids.entries()) {
        const state = results[index].data;
        if (state) library[id] = state;
      }
      return library;
    },
    [ids]
  );
  return useQueries({ queries, combine });
}
