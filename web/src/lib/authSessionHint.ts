export const AUTH_SESSION_HINT_KEY = "h-tosho:auth-hint";

/** Storage that is blocked throws, which each caller treats as no hint. */
const hintStorage = (): Storage | null =>
  typeof window === "undefined" ? null : window.localStorage;

export function readAuthSessionHint(): boolean {
  try {
    return hintStorage()?.getItem(AUTH_SESSION_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeAuthSessionHint(authenticated: boolean): void {
  try {
    if (authenticated) hintStorage()?.setItem(AUTH_SESSION_HINT_KEY, "1");
    else hintStorage()?.removeItem(AUTH_SESSION_HINT_KEY);
  } catch {
    /* ignore quota or storage-restricted environments */
  }
}
