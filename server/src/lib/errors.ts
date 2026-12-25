/** The message of a thrown value, for logs and user-facing errors. */
export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A thrown value as an Error, for a caller that keeps or rethrows it. */
export function toError(e: unknown): Error {
  return e instanceof Error ? e : new Error(String(e));
}
