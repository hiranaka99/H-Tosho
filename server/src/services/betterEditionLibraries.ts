/**
 * The Kavita libraries ticked in the Better editions tab: the ones **Find
 * better editions** searches. They are kept per Kavita server address, so
 * another server starts with nothing ticked, and a library is only ever
 * ticked by the user. A Better Edition Search does not read them: its command
 * names the libraries it covers.
 */
import {
  readTickedLibraries,
  type BetterEditionLibraries,
} from "../contracts/betterEditionSearch.js";
import { parseJson } from "../contracts/guards.js";
import { readStoredValue, writeStoredValue } from "../db/keyValue.js";
import { kavitaConnectionKey } from "./kavitaState.js";
import { getKavitaConnection } from "./settings.js";

const key = () =>
  `better-edition-libraries:${kavitaConnectionKey(getKavitaConnection().baseUrl)}`;

/** The ticked libraries on the current Kavita server; none until some are saved. */
export function getTickedLibraries(): BetterEditionLibraries {
  return (
    readTickedLibraries(parseJson(readStoredValue(key()))) ?? { libraryIds: [] }
  );
}

/** Replace the ticked libraries on the current Kavita server. */
export function setTickedLibraries(
  ticked: BetterEditionLibraries
): BetterEditionLibraries {
  writeStoredValue(key(), JSON.stringify(ticked));
  return getTickedLibraries();
}
