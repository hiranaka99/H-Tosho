import { KavitaClient } from "../kavita/client.js";
import { getKavitaConnection } from "./settings.js";

/** A client for the saved Kavita server, or null when none is set up. */
export function connectedClient(): KavitaClient | null {
  const conn = getKavitaConnection();
  if (!conn.baseUrl || !conn.apiKey) return null;
  return new KavitaClient(conn.baseUrl, conn.apiKey);
}

/** A client for the saved Kavita server, or a plain reason when none is set up. */
export function requireKavitaClient(): KavitaClient {
  const client = connectedClient();
  if (!client) throw new Error("Kavita is not configured");
  return client;
}
