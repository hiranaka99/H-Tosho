import { test as base } from "@playwright/test";
import { WEB_APP_HEADER } from "../../../server/src/contracts/webApp";

/**
 * Playwright's `test`, with the web app's header on what the test itself sends
 * through `page.request`; the server refuses changes without it. The page's own
 * requests are left alone, so a test still fails when the web app forgets it.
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
});
