import type { Hono } from "hono";
import { WEB_APP_HEADER } from "../../src/contracts/webApp.js";

/** The header `createApp()` requires on every request that changes something. */
export const webAppHeaders = { [WEB_APP_HEADER]: "1" };

/** `createApp()`'s app, asked the way the web app asks it: with its header. */
export function asWebApp(app: Hono) {
  return {
    request(url: string, init: RequestInit = {}) {
      const headers = new Headers(init.headers);
      headers.set(WEB_APP_HEADER, "1");
      return app.request(url, { ...init, headers });
    },
  };
}
