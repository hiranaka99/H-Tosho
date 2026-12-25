import { useQuery } from "@tanstack/react-query";
import type { DoujinSource } from "./api/doujin";
import { ehentaiAccount } from "./api/ehentai";
import { QUERY_STALE_TIME, queryKeys } from "./queryKeys";
import {
  watchNeedsAccount,
  watchRulesFor,
} from "../../../server/src/contracts/watchRules";

/** The saved E-Hentai account's view (never secrets), one query shared by every caller. */
export function useEhentaiAccount(enabled = true) {
  return useQuery({
    queryKey: queryKeys.ehentaiAccount(),
    queryFn: ehentaiAccount,
    staleTime: QUERY_STALE_TIME.CONFIG,
    enabled,
  });
}

/**
 * Why a watch on a source can't be added right now, or undefined: the source
 * needs the E-Hentai account, and none is saved. The account is fetched only
 * while one of `sources` needs it.
 */
export function useWatchAccountReason(
  sources: readonly DoujinSource[]
): (source: DoujinSource) => string | undefined {
  const account = useEhentaiAccount(sources.some(watchNeedsAccount));
  return (source) =>
    account.data?.configured === false
      ? watchRulesFor(source).account?.reason
      : undefined;
}
