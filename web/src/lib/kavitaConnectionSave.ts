import type { QueryClient } from "@tanstack/react-query";
import type { KavitaStatus, SaveConnectionReply } from "./api";
import { queryKeys } from "./queryKeys";

/**
 * Query families read from the connected Kavita server. Local Tasks and their
 * logs are not among them: they live in H-Tosho's own database and stay valid
 * across connection changes.
 */
const KAVITA_QUERIES = new Set<string>([
  "libraries",
  "library-series",
  "series",
  "identify",
  "identify-preview",
  "applied-cover",
  "volume-covers",
  "low-confidence",
  "review-series",
  "library-override",
  "history",
  "field-policy",
  "metadata-history",
  "metadata-history-detail",
  "cbz-roots",
  queryKeys.cbzSeriesFiles()[0],
  queryKeys.recommendationLibraries()[0],
  "home-matches",
  "home-activity",
]);

const kavitaQuery = (query: { queryKey: readonly unknown[] }) =>
  KAVITA_QUERIES.has(String(query.queryKey[0]));

/** The server's own address comparison: a trailing slash or URL spelling doesn't make another server. */
function serverKey(baseUrl: string): string {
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
 * now points at another server.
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
  qc.setQueryData<KavitaStatus>(["kavita-status"], {
    configured: true,
    baseUrl: saved.baseUrl,
    hasApiKey: true,
    version: result.version ?? null,
    apiVersion: previous?.apiVersion,
    error: result.connected ? null : (result.error ?? result.test),
  });
  const sameServer =
    previous?.configured === true &&
    previous.baseUrl !== undefined &&
    serverKey(previous.baseUrl) === serverKey(saved.baseUrl);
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
