import { isBoolean, objectOf, optional, type Guard } from "./guards.js";
import {
  isAutomaticCoverRepair,
  type AutomaticCoverRepair,
} from "./coverRepair.js";

export interface UnmatchResult {
  removed: boolean;
  /**
   * Present when a match was removed: what happened to the series cover. The
   * match is already gone, so a failed repair is reported, not thrown.
   */
  coverRepair?: AutomaticCoverRepair;
}

export const isUnmatchResponse: Guard<UnmatchResult & { ok: boolean }> =
  objectOf({
    ok: isBoolean,
    removed: isBoolean,
    coverRepair: optional(isAutomaticCoverRepair),
  });
