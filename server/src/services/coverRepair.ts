import type { CoverRepairOutcome } from "../contracts/coverRepair.js";
import { libraryMutations } from "../lib/mutations.js";
import { protectedMerge } from "../merge/index.js";
import {
  repairSeriesCoverWithinLock,
  type CoverRepairClient,
  type CoverRepairOptions,
} from "./coverRepairWithinLock.js";

export {
  CoverRepairError,
  coverRepairTiming,
  repairMissingCoverWithinLock,
  repairSeriesCoverWithinLock,
  type CoverRepairClient,
  type CoverRepairOptions,
} from "./coverRepairWithinLock.js";

/** Restore a missing series cover in Kavita. Takes the series mutation lock. */
export function repairSeriesCover(
  client: CoverRepairClient,
  seriesId: number,
  options: CoverRepairOptions
): Promise<CoverRepairOutcome> {
  return libraryMutations.run(
    [`series:${seriesId}`],
    async () => {
      await protectedMerge.recoverSeriesWithinLock(seriesId);
      return repairSeriesCoverWithinLock(client, seriesId, options);
    },
    options.signal
  );
}
