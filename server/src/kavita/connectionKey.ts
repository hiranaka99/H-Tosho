let lastRawUrl: string | undefined;
let lastKey = "";

/** The normalized Kavita server address that server-scoped rows are stored under. */
export function kavitaConnectionKey(baseUrl: string): string {
  if (baseUrl === lastRawUrl) return lastKey;
  const value = baseUrl.trim();
  let key: string;
  try {
    key = new URL(value).href.replace(/\/+$/, "");
  } catch {
    key = value.replace(/\/+$/, "");
  }
  lastRawUrl = baseUrl;
  lastKey = key;
  return key;
}
