/** The message of a thrown value, for logs and user-facing errors. */
export function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
