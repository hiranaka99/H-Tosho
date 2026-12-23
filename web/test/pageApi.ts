import assert from "node:assert/strict";
import { afterEach, beforeEach, mock } from "node:test";

type Reply = (request: { url: URL; body: unknown }) => unknown;

/** Serve JSON (or a ready Response) over fetch so page tests run the same clients and guards as the app. */
export function mockPageApi() {
  const routes = new Map<string, Reply>();
  const requests: string[] = [];
  beforeEach(() => {
    routes.clear();
    requests.length = 0;
    // Happy DOM's timeout keeps the process alive for 30s after a mocked GET.
    mock.method(AbortSignal, "timeout", () => new AbortController().signal);
    mock.method(
      globalThis,
      "fetch",
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input), location.origin);
        requests.push(url.href);
        const route = `${init?.method ?? "GET"} ${url.pathname}`;
        const reply = routes.get(route);
        assert.ok(reply, `Unexpected request ${route}`);
        const body: unknown = init?.body
          ? JSON.parse(String(init.body))
          : undefined;
        const answer = await reply({ url, body });
        return answer instanceof Response ? answer : Response.json(answer);
      }
    );
  });
  afterEach(() => mock.restoreAll());
  function serve(route: string, reply: Reply) {
    const handler = mock.fn(reply);
    routes.set(route, handler);
    return handler;
  }
  return { serve, requests };
}
