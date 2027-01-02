import { test as base } from "@playwright/test";
import { WEB_APP_HEADER } from "../../../server/src/contracts/webApp";
import { recommendationSet } from "./fixtures";

/**
 * Playwright's `test`, with the web app's header on what the test itself sends
 * through `page.request` (the server refuses changes without it; the page's own
 * requests are left alone so a test still fails if the app forgets it), plus an
 * empty default `/api/recommendations` reply so tests don't hit live providers
 * unless they override it with `page.route`.
 */
export const test = base.extend({
  context: async ({ context }, provide) => {
    const { request } = context;
    const send = request.fetch.bind(request);
    request.fetch = (url, options) =>
      send(url, {
        ...options,
        headers: { ...options?.headers, [WEB_APP_HEADER]: "1" },
      });
    await provide(context);
  },
  page: async ({ page }, provide) => {
    // Registered on `page` (not `context`) so `page.unrouteAll()` disables
    // Chromium's Fetch interception when a test checks synchronous MemoryCache.
    await page.route("**/api/recommendations", (route) =>
      route.fulfill({ json: recommendationSet() })
    );
    await provide(page);
  },
});
