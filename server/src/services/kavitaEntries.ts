import { and, eq, inArray } from "drizzle-orm";
import { getDb, schema } from "../db/index.js";
import { parseJson, readField } from "../contracts/guards.js";
import type { KavitaSeries } from "../kavita/types.js";
import { parseManualProviderUrl } from "../match/manualMatch.js";
import { kavitaConnectionKey } from "./kavitaState.js";
import { getKavitaConnection } from "./settings.js";

/**
 * The Metadata Provider entries Kavita stores for a series, as evidence for
 * matching it. Kavita+ can look a series up by its web link and store what it
 * finds, so once H-Tosho has written the link to one of these entries, they
 * may all come from its own match and say nothing new.
 */
export function kavitaEntries(
  series: Pick<KavitaSeries, "id" | "providerEntries">
): Record<string, string> {
  const entries = series.providerEntries;
  if (!entries) return {};
  const ops = schema.metadataOperations;
  const ownLink = getDb()
    .select({ desiredJson: ops.desiredJson })
    .from(ops)
    .where(
      and(
        eq(
          ops.connectionKey,
          kavitaConnectionKey(getKavitaConnection().baseUrl)
        ),
        eq(ops.seriesId, series.id),
        inArray(ops.origin, ["provider-apply", "automatic-sync"])
      )
    )
    .all()
    .some(({ desiredJson }) => {
      const url = readField(parseJson(desiredJson), "url");
      const entry =
        typeof url === "string" ? parseManualProviderUrl(url) : null;
      return (
        entry !== null && entries[entry.providerId] === entry.providerSeriesId
      );
    });
  return ownLink ? {} : entries;
}
