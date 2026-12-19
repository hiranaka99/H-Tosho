import type { MatchUpdate } from "../../../../server/src/contracts/matchUpdates";
import { type RequestSignalOption, request, requestGet } from "./core";
import type { Job } from "./jobs";
import { isOk, isQueuedJob } from "./responses/common";
import {
  isHomeMatches,
  isHomeUpdates,
  isHomeActivityList,
  isCountReply,
} from "./responses/home";
import type { MatchCandidate } from "./series";

export type {
  MatchUpdate,
  MatchUpdateChange,
} from "../../../../server/src/contracts/matchUpdates";

export interface MatchSuggestion {
  seriesId: number;
  name: string;
  libraryId: number;
  libraryName: string;
  cover: string | null;
  checkedAt: string;
  candidate: MatchCandidate;
}
export interface HomeMatches {
  items: MatchSuggestion[];
  configured: boolean;
  scan: Job | null;
}
export interface HomeUpdates {
  items: MatchUpdate[];
  configured: boolean;
  refresh: Job | null;
}
export interface HomeActivity {
  id: string;
  title: string;
  action: string;
  createdAt: string;
  href: string;
  /** First error of a failed sync. */ detail?: string | null;
}

export const homeMatches = (options?: RequestSignalOption) =>
  requestGet(isHomeMatches, "/home/matches", options);

export const scanMatchable = () =>
  request(isQueuedJob, "/home/matches/scan", {
    method: "POST",
  });

export const rejectMatchCandidate = (item: MatchSuggestion) =>
  request(isOk, `/home/matches/${item.seriesId}/reject`, {
    method: "POST",
    body: JSON.stringify({
      providerId: item.candidate.providerId,
      providerSeriesId: item.candidate.providerSeriesId,
    }),
  });

export const restoreMatchCandidate = (item: MatchSuggestion) =>
  request(isOk, `/home/matches/${item.seriesId}/reject`, {
    method: "DELETE",
    body: JSON.stringify({
      providerId: item.candidate.providerId,
      providerSeriesId: item.candidate.providerSeriesId,
    }),
  });

export const homeActivity = (options?: RequestSignalOption) =>
  requestGet(isHomeActivityList, "/home/activity", options);

export const homeUpdates = (options?: RequestSignalOption) =>
  requestGet(isHomeUpdates, "/home/updates", options);

export const refreshMatchedSeries = () =>
  request(isQueuedJob, "/home/updates/refresh", {
    method: "POST",
  });

export const dismissMatchUpdate = (seriesId: number, dismissed: boolean) =>
  request(isOk, `/home/updates/${seriesId}/dismiss`, {
    method: dismissed ? "POST" : "DELETE",
  });

/** How many Better Edition finds are waiting to be reviewed: the total of the waiting list. */
export const betterEditionWaitingCount = (options?: RequestSignalOption) =>
  requestGet(isCountReply, "/doujin/better-editions/count", options);
