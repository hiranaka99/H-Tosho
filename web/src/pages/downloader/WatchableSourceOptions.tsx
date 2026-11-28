import { WATCHABLE_DOUJIN_SOURCES } from "../../../../server/src/contracts/doujinProviders/index";
import { SOURCE_LABELS } from "./state";

/** One `<option>` per Doujin Provider whose searches can be watched. */
export function WatchableSourceOptions() {
  return WATCHABLE_DOUJIN_SOURCES.map((id) => (
    <option key={id} value={id}>
      {SOURCE_LABELS[id]}
    </option>
  ));
}
