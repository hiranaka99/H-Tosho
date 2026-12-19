import {
  isBoolean,
  isNumber,
  isString,
  maybe,
  optional,
  type ShapeOf,
} from "../../../../../server/src/contracts/guards";

/** Match fields common to the shelf projection and local match record. */
export const seriesMatchFields = {
  status: isString,
  providerId: maybe(isString),
  providerSeriesId: maybe(isString),
  matchScore: maybe(isNumber),
  /** A user explicitly accepted this candidate. */
  confirmed: optional(isBoolean),
  lastSyncedAt: maybe(isString),
  errorMessage: maybe(isString),
};
export type SeriesMatchFields = ShapeOf<typeof seriesMatchFields>;
