/**
 * The Kavita libraries ticked in the Better editions tab: the ones **Find
 * better editions** searches. They are kept per Kavita server address, so
 * another server starts with nothing ticked, and a library is only ever
 * ticked by the user. A Better Edition Search does not read them: its command
 * names the libraries it covers.
 */
import { eq } from "drizzle-orm";
import {
  readTickedLibraries,
  type BetterEditionLibraries,
} from "../contracts/betterEditionSearch.js";
import { parseJson } from "../contracts/guards.js";
import { getDb, schema } from "../db/index.js";
import { kavitaConnectionKey } from "./kavitaState.js";
import { getKavitaConnection } from "./settings.js";

const store = schema.keyValueStore;
const key = () =>
  `better-edition-libraries:${kavitaConnectionKey(getKavitaConnection().baseUrl)}`;

/** The ticked libraries on the current Kavita server; none until some are saved. */
export function getTickedLibraries(): BetterEditionLibraries {
  const row = getDb()
    .select({ valueJson: store.valueJson })
    .from(store)
    .where(eq(store.key, key()))
    .get();
  return (
    readTickedLibraries(row ? parseJson(row.valueJson) : null) ?? {
      libraryIds: [],
    }
  );
}

/** Replace the ticked libraries on the current Kavita server. */
export function setTickedLibraries(
  ticked: BetterEditionLibraries
): BetterEditionLibraries {
  const valueJson = JSON.stringify(ticked);
  getDb()
    .insert(store)
    .values({ key: key(), valueJson })
    .onConflictDoUpdate({ target: store.key, set: { valueJson } })
    .run();
  return getTickedLibraries();
}
