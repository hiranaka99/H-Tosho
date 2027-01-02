import type {
  CountReply,
  HomeActivity,
  HomeMatches,
  HomeUpdates,
  MatchSuggestion,
  OkReply,
  QueuedJobReply,
} from "../../../../server/src/contracts/replies";
import { type GetRequestOptions, requestGet, send } from "./core";

export type {
  MatchSuggestion,
  HomeMatches,
  HomeUpdates,
  HomeActivity,
} from "../../../../server/src/contracts/replies";

export type { MatchUpdate } from "../../../../server/src/contracts/matchUpdates";

export const homeMatches = (options?: GetRequestOptions) =>
  requestGet<HomeMatches>("/home/matches", options);

export const scanMatchable = () =>
  send<QueuedJobReply>("POST", "/home/matches/scan");

export const rejectMatchCandidate = (item: MatchSuggestion) =>
  send<OkReply>("POST", `/home/matches/${item.seriesId}/reject`, {
    providerId: item.candidate.providerId,
    providerSeriesId: item.candidate.providerSeriesId,
  });

export const restoreMatchCandidate = (item: MatchSuggestion) =>
  send<OkReply>("DELETE", `/home/matches/${item.seriesId}/reject`, {
    providerId: item.candidate.providerId,
    providerSeriesId: item.candidate.providerSeriesId,
  });

export const homeActivity = (options?: GetRequestOptions) =>
  requestGet<HomeActivity[]>("/home/activity", options);

export const homeUpdates = (options?: GetRequestOptions) =>
  requestGet<HomeUpdates>("/home/updates", options);

export const refreshMatchedSeries = () =>
  send<QueuedJobReply>("POST", "/home/updates/refresh");

export const dismissMatchUpdate = (seriesId: number, dismissed: boolean) =>
  send<OkReply>(
    dismissed ? "POST" : "DELETE",
    `/home/updates/${seriesId}/dismiss`
  );

/** How many Better Edition finds are waiting to be reviewed: the total of the waiting list. */
export const betterEditionWaitingCount = (options?: GetRequestOptions) =>
  requestGet<CountReply>("/doujin/better-editions/count", options);
