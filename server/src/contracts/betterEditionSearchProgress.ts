/**
 * How far a Better Edition Search has got, per Doujin Provider. The search
 * reports it while it runs; its Task keeps the last report, also after the
 * Task is cancelled or fails, so the web can show a running search's progress
 * and a settled search's count of new finds. Pure module.
 */

import { countOf } from "./betterEditionSearch.js";
import { isDoujinSource, type DoujinSource } from "./doujin.js";
import {
  arrayOf,
  isNonNegativeInteger,
  isString,
  literal,
  objectOf,
  optional,
  type Guard,
} from "./guards.js";

/**
 * Where a Doujin Provider's lane is:
 * - `searching`: it has queries left to send. A search that was cancelled or
 *   failed leaves its unfinished lanes in this state.
 * - `done`: it got through all its artists.
 * - `stopped`: it gave up before its last artist; `reason` says why.
 * - `skipped`: it sends no query at all in this search; `reason` says why.
 */
export const BETTER_EDITION_LANE_STATES = [
  "searching",
  "done",
  "stopped",
  "skipped",
] as const;
export type BetterEditionLaneState =
  (typeof BETTER_EDITION_LANE_STATES)[number];

/** One Doujin Provider's lane. */
export interface BetterEditionLaneProgress {
  source: DoujinSource;
  state: BetterEditionLaneState;
  /** Artists the lane has got through: every query for them was sent, whether it completed or failed. */
  artistsDone: number;
  /** Artists the lane set out to search in this search. Zero for a skipped lane. */
  artistsTotal: number;
  /** Why the lane stopped or was skipped: one of `LANE_STOP_REASONS` or `LANE_SKIP_REASONS`. */
  reason?: string;
}

export interface BetterEditionSearchProgress {
  /** One entry per Doujin Provider, searched or skipped, in a fixed order. */
  lanes: BetterEditionLaneProgress[];
  /** Galleries stored as finds for the first time by this search, so far. */
  newFinds: number;
}

const isProgress: Guard<BetterEditionSearchProgress> = objectOf({
  lanes: arrayOf(
    objectOf({
      source: isDoujinSource,
      state: literal(...BETTER_EDITION_LANE_STATES),
      artistsDone: isNonNegativeInteger,
      artistsTotal: isNonNegativeInteger,
      reason: optional(isString),
    })
  ),
  newFinds: isNonNegativeInteger,
});

/** A Task's kept progress as a Better Edition Search's, or null when it is not one. */
export function readBetterEditionSearchProgress(
  detail: unknown
): BetterEditionSearchProgress | null {
  return isProgress(detail) ? detail : null;
}

/** The single progress pair of the search's Task: artists done out of artists to search, over every lane. */
export function totalBetterEditionProgress(
  progress: BetterEditionSearchProgress
): { current: number; total: number } {
  let current = 0;
  let total = 0;
  for (const lane of progress.lanes) {
    current += lane.artistsDone;
    total += lane.artistsTotal;
  }
  return { current, total };
}

/**
 * A lane's progress in words, without the Doujin Provider's name: "3 of 12
 * artists", "12 of 12 artists, done", "Stopped at 4 of 12 artists: 3 queries
 * in a row failed" or "Skipped: no account is saved". A skipped lane never
 * reads as zero progress.
 */
export function describeLaneProgress(lane: BetterEditionLaneProgress): string {
  if (lane.state === "skipped")
    return lane.reason ? `Skipped: ${lane.reason}` : "Skipped";
  const reached = `${lane.artistsDone} of ${countOf(lane.artistsTotal, "artist", "artists")}`;
  if (lane.state === "stopped")
    return `Stopped at ${reached}${lane.reason ? `: ${lane.reason}` : ""}`;
  return lane.state === "done" ? `${reached}, done` : reached;
}
