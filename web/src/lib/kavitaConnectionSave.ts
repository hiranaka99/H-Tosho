import type { QueryClient } from "@tanstack/react-query";
import type { KavitaStatus, SaveConnectionReply } from "./api/libraries";
import { queryKeys } from "./queryKeys";

/**
 * Query families read from the connected Kavita server. Local Tasks and their
 * logs are not among them: they live in H-Tosho's own database and stay valid
 * across connection changes.
 */
const KAVITA_QUERIES = new Set<string>(
  [
    queryKeys.libraries(),
    queryKeys.librarySeries(),
    queryKeys.series(),
    queryKeys.identify(),
    queryKeys.identifyPreview(),
    queryKeys.appliedCover(),
    queryKeys.volumeCovers(),
    queryKeys.lowConfidence(),
    queryKeys.libraryOverride(),
    queryKeys.fieldPolicy(),
    queryKeys.metadataHistory(),
    queryKeys.metadataHistoryDetail(),
    queryKeys.cbzRoots(),
    queryKeys.cbzSeriesFiles(),
    queryKeys.recommendationLibraries(),
    queryKeys.homeMatches(),
    queryKeys.homeUpdates(),
    queryKeys.homeActivity(),
  ].map(([root]) => root)
);

const kavitaQuery = (query: { queryKey: readonly unknown[] }) =>
  KAVITA_QUERIES.has(String(query.queryKey[0]));

/** The server's own address comparison: a trailing slash or URL spelling doesn't make another server. */
export function serverKey(baseUrl: string): string {
  const value = baseUrl.trim();
  try {
    return new URL(value).href.replace(/\/+$/, "");
  } catch {
    return value.replace(/\/+$/, "");
  }
}

/**
 * Applies a saved Kavita connection to the client caches. The save response
 * already carries the connection test the server cached for `/kavita/status`,
 * so the status is set from it rather than refetched. Kavita data is refreshed
 * in the background when only the Auth Key changed, and reset when the address
 * now points at another server. The reply names the address the save replaced,
 * which the status may not have loaded or may show out of date.
 */
export async function applyKavitaConnectionSave(
  qc: QueryClient,
  {
    previous,
    saved,
    result,
  }: {
    previous: KavitaStatus | undefined;
    saved: { baseUrl: string; apiKey: string };
    result: SaveConnectionReply;
  }
): Promise<void> {
  const sameServer =
    !result.installationChanged &&
    result.previousBaseUrl.trim() !== "" &&
    serverKey(result.previousBaseUrl) === serverKey(saved.baseUrl);
  qc.setQueryData<KavitaStatus>(queryKeys.kavitaStatus(), {
    configured: true,
    baseUrl: saved.baseUrl,
    hasApiKey: true,
    version: result.version ?? null,
    // Describes the server the status was read from, so only that one keeps it.
    ...(!result.installationChanged &&
    previous?.apiVersion !== undefined &&
    previous.baseUrl !== undefined &&
    serverKey(previous.baseUrl) === serverKey(saved.baseUrl)
      ? { apiVersion: previous.apiVersion }
      : {}),
    error: result.connected ? null : (result.error ?? result.test),
  });
  if (sameServer) {
    void qc.invalidateQueries({ predicate: kavitaQuery });
    return;
  }
  // Another server's data must never show under this one, even briefly.
  await qc.cancelQueries({ predicate: kavitaQuery });
  qc.removeQueries({
    predicate: (query) => kavitaQuery(query) && query.getObserversCount() === 0,
  });
  void qc.resetQueries({ predicate: kavitaQuery });
}
