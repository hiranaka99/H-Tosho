import type { AutomaticCoverRepair } from "./coverRepair.js";

export interface UnmatchResult {
  removed: boolean;
  /**
   * Present when a match was removed: what happened to the series cover. The
   * match is already gone, so a failed repair is reported, not thrown.
   */
  coverRepair?: AutomaticCoverRepair;
}

export type UnmatchReply = UnmatchResult & { ok: boolean };
