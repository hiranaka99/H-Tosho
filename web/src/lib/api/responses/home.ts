import {
  arrayOf,
  isBoolean,
  isNumber,
  isString,
  maybe,
  nullable,
  objectOf,
  type Guard,
} from "../../../../../server/src/contracts/guards";
import { isMatchUpdate } from "../../../../../server/src/contracts/matchUpdates";
import type { HomeMatches, HomeUpdates, HomeActivity } from "../home";
import { isJob } from "./jobs";
import { isMatchCandidate } from "./matchCandidate";

export const isHomeMatches: Guard<HomeMatches> = objectOf({
  items: arrayOf(
    objectOf({
      seriesId: isNumber,
      name: isString,
      libraryId: isNumber,
      libraryName: isString,
      cover: nullable(isString),
      checkedAt: isString,
      candidate: isMatchCandidate,
    })
  ),
  configured: isBoolean,
  scan: nullable(isJob),
});

export const isHomeUpdates: Guard<HomeUpdates> = objectOf({
  items: arrayOf(isMatchUpdate),
  configured: isBoolean,
  refresh: nullable(isJob),
});

export const isHomeActivity: Guard<HomeActivity> = objectOf({
  id: isString,
  title: isString,
  action: isString,
  createdAt: isString,
  href: isString,
  detail: maybe(isString),
});

export const isHomeActivityList = arrayOf(isHomeActivity);

export const isCountReply = objectOf({ count: isNumber });
