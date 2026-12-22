import {
  isBoolean,
  isNumber,
  isString,
  objectOf,
  optional,
  type Guard,
} from "../../../../../server/src/contracts/guards";
import type { MatchCandidate } from "../series";

export const isMatchCandidate: Guard<MatchCandidate> = objectOf({
  providerId: isString,
  providerSeriesId: isString,
  title: isString,
  type: isString,
  year: optional(isNumber),
  coverUrl: optional(isString),
  summary: optional(isString),
  score: isNumber,
  idInKavita: optional(isBoolean),
});
