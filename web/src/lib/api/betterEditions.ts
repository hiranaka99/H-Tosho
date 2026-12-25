import type {
  BetterEditionFindRef,
  BetterEditionFindView,
  BetterEditionFindPage,
  BetterEditionLibraries,
} from "../../../../server/src/contracts/betterEditionSearch";
import type { JobPayloads } from "../../../../server/src/contracts/jobs";
import type {
  IdReply,
  OkReply,
} from "../../../../server/src/contracts/replies";
import { type GetRequestOptions, requestGet, send } from "./core";

/** One page of the Better Edition finds in a view: waiting to be reviewed, or dismissed. */
export const betterEditionFinds = (
  page: {
    view: BetterEditionFindView;
    offset: number;
    limit: number;
  },
  options?: GetRequestOptions
) =>
  requestGet<BetterEditionFindPage>(
    `/doujin/better-editions?offset=${page.offset}&limit=${page.limit}&view=${page.view}`,
    options
  );

/** Dismiss finds: they leave the waiting list and are listed as dismissed. */
export const dismissBetterEditionFinds = (items: BetterEditionFindRef[]) =>
  send<OkReply>("POST", "/doujin/better-editions/dismiss", { items });

/** Restore dismissed finds to the waiting list. */
export const restoreBetterEditionFinds = (items: BetterEditionFindRef[]) =>
  send<OkReply>("POST", "/doujin/better-editions/restore", { items });

/** Queue a Better Edition Search; refused (409) while one is queued or running. */
export const startBetterEditionSearch = (
  command: JobPayloads["find-better-editions"]
) => send<IdReply>("POST", "/doujin/better-editions/search", command);

/** The Kavita libraries ticked for a Better Edition Search, on this Kavita server. */
export const betterEditionLibraries = (options?: GetRequestOptions) =>
  requestGet<BetterEditionLibraries>(
    "/doujin/better-editions/libraries",
    options
  );

/** Replace the ticked libraries; the reply is what was saved. */
export const saveBetterEditionLibraries = (libraryIds: number[]) =>
  send<BetterEditionLibraries>("PUT", "/doujin/better-editions/libraries", {
    libraryIds,
  });
