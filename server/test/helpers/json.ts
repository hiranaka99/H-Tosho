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
