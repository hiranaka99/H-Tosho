import type { Context } from "hono";
import { isRecord } from "../contracts/guards.js";

/**
 * The request's JSON body when it is an object. A missing or malformed body,
 * or JSON that is not an object (a list, a string, null), gives `null`; each
 * field still needs checking before use.
 */
export async function readJsonObject(
  c: Context
): Promise<Record<string, unknown> | null> {
  const body: unknown = await c.req.json().catch(() => null);
  return isRecord(body) ? body : null;
}
