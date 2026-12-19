export const AUTH_SESSION_HINT_KEY = "h-tosho:auth-hint";

function defaultHintStorage(): Storage | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

export function readAuthSessionHint(
  storage: Storage | null = defaultHintStorage()
): boolean {
  if (!storage) return false;
  try {
    return storage.getItem(AUTH_SESSION_HINT_KEY) === "1";
  } catch {
    return false;
  }
}

export function writeAuthSessionHint(
  authenticated: boolean,
  storage: Storage | null = defaultHintStorage()
): void {
  if (!storage) return;
  try {
    if (authenticated) {
      storage.setItem(AUTH_SESSION_HINT_KEY, "1");
    } else {
      storage.removeItem(AUTH_SESSION_HINT_KEY);
    }
  } catch {
    /* ignore quota or storage-restricted environments */
  }
}
