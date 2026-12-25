/**
 * Parse a JSON response body for assertions. Node's `Response.json()` resolves
 * to `unknown`; tests read ad-hoc fields off API replies, so this is typed like
 * `JSON.parse()` and the assertions themselves check the shape.
 */
export async function readJson(
  response: Response
): Promise<ReturnType<typeof JSON.parse>> {
  return JSON.parse(await response.text());
}

/** Send a JSON body to a route. The app is passed in: it loads after the data folder is set. */
export function sendJson(
  app: {
    request(url: string, init: RequestInit): Response | Promise<Response>;
  },
  method: string,
  url: string,
  body: unknown,
  headers: Record<string, string> = {}
): Response | Promise<Response> {
  return app.request(url, {
    method,
    headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
