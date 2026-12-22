/** Replaced at build time by Vite's `define` (root package.json version). */
declare const HTOSHO_APP_VERSION: string | null | undefined;

/** App version shown in the UI, inlined at build time so startup needs no `/api/version` request. */
export const APP_VERSION: string | null =
  typeof HTOSHO_APP_VERSION === "string" ? HTOSHO_APP_VERSION : null;
