import {
  isBetterEditionFindPage,
  isBetterEditionLibraries,
  type BetterEditionFindRef,
  type BetterEditionFindView,
} from "../../../../server/src/contracts/betterEditionSearch";
import type { JobPayloads } from "../../../../server/src/contracts/jobs";
import { type RequestSignalOption, request, requestGet } from "./core";
import { isNullableJob } from "./responses/betterEditions";
import { isOk, isIdReply } from "./responses/common";

/** One page of the Better Edition finds in a view: waiting to be reviewed, or dismissed. */
export const betterEditionFinds = (
  page: {
    view: BetterEditionFindView;
    offset: number;
    limit: number;
  },
  options?: RequestSignalOption
) =>
  requestGet(
    isBetterEditionFindPage,
    `/doujin/better-editions?offset=${page.offset}&limit=${page.limit}&view=${page.view}`,
    options
  );

/** Dismiss finds: they leave the waiting list and are listed as dismissed. */
export const dismissBetterEditionFinds = (items: BetterEditionFindRef[]) =>
  request(isOk, "/doujin/better-editions/dismiss", {
    method: "POST",
    body: JSON.stringify({ items }),
  });

/** Restore dismissed finds to the waiting list. */
export const restoreBetterEditionFinds = (items: BetterEditionFindRef[]) =>
  request(isOk, "/doujin/better-editions/restore", {
    method: "POST",
    body: JSON.stringify({ items }),
  });

/** The queued or running Better Edition Search, else the latest one, else null. */
export const betterEditionSearchStatus = (options?: RequestSignalOption) =>
  requestGet(isNullableJob, "/doujin/better-editions/search", options);

/** Queue a Better Edition Search; refused (409) while one is queued or running. */
export const startBetterEditionSearch = (
  command: JobPayloads["find-better-editions"]
) =>
  request(isIdReply, "/doujin/better-editions/search", {
    method: "POST",
    body: JSON.stringify(command),
  });

/** The Kavita libraries ticked for a Better Edition Search, on this Kavita server. */
export const betterEditionLibraries = (options?: RequestSignalOption) =>
  requestGet(
    isBetterEditionLibraries,
    "/doujin/better-editions/libraries",
    options
  );

/** Replace the ticked libraries; the reply is what was saved. */
export const saveBetterEditionLibraries = (libraryIds: number[]) =>
  request(isBetterEditionLibraries, "/doujin/better-editions/libraries", {
    method: "PUT",
    body: JSON.stringify({ libraryIds }),
  });
