/** The normalized Kavita server address that server-scoped rows are stored under. */
export function kavitaConnectionKey(baseUrl: string): string {
  const value = baseUrl.trim();
  try {
    return new URL(value).href.replace(/\/+$/, "");
  } catch {
    return value.replace(/\/+$/, "");
  }
}
