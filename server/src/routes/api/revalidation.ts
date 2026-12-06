import { createHash } from "node:crypto";
import type { Context } from "hono";
import { PROCESS_REVISION_ID } from "../../db/revisions.js";

/**
 * Conditional GETs for replies built from tracked revisions: the client keeps
 * its copy and asks again each time (`no-cache`), and an unchanged reply costs
 * a `304` with no body instead of the queries that build it.
 */

/** A weak tag for everything a reply depends on, cheap to compute before building it. */
export function revisionTag(...parts: unknown[]): string {
  const digest = createHash("sha1")
    .update(JSON.stringify([PROCESS_REVISION_ID, ...parts]))
    .digest("base64url")
    .slice(0, 22);
  return `W/"${digest}"`;
}

const opaque = (tag: string) => tag.trim().replace(/^W\//, "");

/** Whether the request already holds the reply tagged `tag` (weak comparison). */
function isNotModified(c: Context, tag: string): boolean {
  const header = c.req.header("If-None-Match");
  if (!header) return false;
  const wanted = opaque(tag);
  return header
    .split(",")
    .some(
      (candidate) => candidate.trim() === "*" || opaque(candidate) === wanted
    );
}

/**
 * Answer `304` when the client's copy is current; otherwise build the reply.
 * `tag` is read again after building, because building can itself tidy rows
 * (and so move a revision), and the client should hold the tag of what it got.
 */
export function revalidated(
  c: Context,
  tag: () => string,
  build: () => unknown
): Response {
  const before = tag();
  c.header("Cache-Control", "no-cache");
  if (isNotModified(c, before)) {
    c.header("ETag", before);
    return c.body(null, 304);
  }
  const body = build();
  c.header("ETag", tag());
  return c.json(body);
}
