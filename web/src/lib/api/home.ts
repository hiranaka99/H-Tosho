import type {
  CountReply,
  HomeActivity,
  HomeMatches,
  HomeUpdates,
  MatchSuggestion,
  OkReply,
  QueuedJobReply,
} from "../../../../server/src/contracts/replies";
import { type GetRequestOptions, request, requestGet, send } from "./core";

export type {
  MatchSuggestion,
  HomeMatches,
  HomeUpdates,
  HomeActivity,
} from "../../../../server/src/contracts/replies";

export type {
  MatchUpdate,
  MatchUpdateChange,
} from "../../../../server/src/contracts/matchUpdates";

export const homeMatches = (options?: GetRequestOptions) =>
  requestGet<HomeMatches>("/home/matches", options);

export const scanMatchable = () =>
  request<QueuedJobReply>("/home/matches/scan", {
    method: "POST",
  });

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
  request<QueuedJobReply>("/home/updates/refresh", {
    method: "POST",
  });

export const dismissMatchUpdate = (seriesId: number, dismissed: boolean) =>
  request<OkReply>(`/home/updates/${seriesId}/dismiss`, {
    method: dismissed ? "POST" : "DELETE",
  });

/** How many Better Edition finds are waiting to be reviewed: the total of the waiting list. */
export const betterEditionWaitingCount = (options?: GetRequestOptions) =>
  requestGet<CountReply>("/doujin/better-editions/count", options);
