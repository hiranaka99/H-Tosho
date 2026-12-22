import type { Context, Next } from "hono";
import { NOT_FROM_WEB_APP, WEB_APP_HEADER } from "../contracts/webApp.js";

/** Methods that only read. Any other method needs the web app's header. */
const READ_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Whether H-Tosho's own web app sent this request, not another app's page. */
export function isFromWebApp(c: Context): boolean {
  return c.req.header(WEB_APP_HEADER) !== undefined;
}

/**
 * Refuse every change the web app didn't ask for. Browsers share the session
 * with pages of other apps on the same host, but such a page can't add the
 * header: its browser first asks for a permission the server never gives.
 * Host and Origin aren't compared, since a reverse proxy may change either.
 */
export async function webAppOnly(c: Context, next: Next) {
  if (READ_METHODS.has(c.req.method) || isFromWebApp(c)) return next();
  // A tab left open from an older version shows this text as it is.
  return c.json(
    {
      error:
        "H-Tosho was updated. Reload the page to continue. Only H-Tosho's own web app can make changes.",
      code: NOT_FROM_WEB_APP,
    },
    403
  );
}
