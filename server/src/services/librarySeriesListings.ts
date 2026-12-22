import { createHash } from "node:crypto";
import { BoundedTtlCache } from "../lib/boundedTtlCache.js";
import {
  compressBody,
  etagMatches,
  negotiateEncoding,
  toUint8Array,
  worthCompressing,
} from "../lib/httpCompress.js";
import type { JobType } from "../contracts/jobs.js";
import { jobQueue } from "../jobs/queue.js";
import { onSettingChange } from "./settings.js";

/**
 * Library series listings and the Review Queue are kept for a few
 * seconds, so reopening Libraries or coming back from a dialog or another tab
 * skips the Kavita fan-out, the serialization and the compression.
 *
 * A listing holds its JSON body, its ETag and each compressed form once a
 * client asked for it. Writes that change what a listing shows drop it at
 * once: match writes and metadata or cover invalidations drop the listings
 * holding that series; a Task that settles (unless it cannot change a listing,
 * see `LISTING_NEUTRAL_TASKS`) or a Kavita connection change drops all.
 */
const TTL_MS = 8_000;
/** A listing of thousands of series is a few MB with its compressed forms. */
const MAX_LISTINGS = 16;

export interface BuiltListing {
  json: string;
  seriesIds: readonly number[];
  /**
   * False when part of the listing stands in for a read that failed, such as
   * Kavita metadata that could not be read; the next request retries it.
   */
  complete: boolean;
}

interface Listing {
  body: Buffer;
  etag: string;
  seriesIds: ReadonlySet<number>;
  encoded: Map<"br" | "gzip", Promise<Buffer>>;
}

const listings = new BoundedTtlCache<Listing>({
  ttlMs: TTL_MS,
  maxEntries: MAX_LISTINGS,
});
/** Builds in progress, so concurrent requests for one listing share one fan-out. */
interface PendingListing {
  result: Promise<Listing>;
  invalidated: Set<number>;
}
const inflight = new Map<string, PendingListing>();
let generation = 0;

onSettingChange("kavita-connection", () => invalidateLibrarySeriesListings());

/**
 * Task types whose Settle cannot change what a listing shows: they write only
 * match suggestions (`scan-matchable`), the latest provider state of matched
 * series (`refresh-matched`), a library's auto-match settings
 * (`clear-overrides`), watched-search finds or Better Edition finds. The web
 * Settle tracker leaves the shelves alone for the same Tasks.
 */
const LISTING_NEUTRAL_TASKS: ReadonlySet<JobType> = new Set([
  "scan-matchable",
  "refresh-matched",
  "clear-overrides",
  "check-watched-searches",
  "find-better-editions",
]);
// Scans, matches, syncs, merges and deletes rewrite series in Kavita and in
// match rows, so their Settle drops every cached listing.
jobQueue.onSettled(({ type }) => {
  if (!LISTING_NEUTRAL_TASKS.has(type)) invalidateLibrarySeriesListings();
});

/**
 * Drop the cached listings that show any of `seriesIds`, or every listing
 * when no ids are given. A pending build only knows its membership once
 * Kavita answers, so check writes against the returned ids then.
 */
export function invalidateLibrarySeriesListings(
  seriesIds?: Iterable<number>
): void {
  if (seriesIds === undefined) {
    generation++;
    inflight.clear();
    listings.clear();
    return;
  }
  const ids = [...seriesIds];
  for (const pending of inflight.values()) {
    for (const id of ids) pending.invalidated.add(id);
  }
  listings.deleteWhere((listing) =>
    ids.some((id) => listing.seriesIds.has(id))
  );
}

async function buildListing(build: () => Promise<BuiltListing>) {
  const built = await build();
  const body = Buffer.from(built.json);
  const listing: Listing = {
    body,
    etag: `W/"${body.length.toString(36)}-${createHash("sha1").update(body).digest("base64url").slice(0, 22)}"`,
    seriesIds: new Set(built.seriesIds),
    encoded: new Map(),
  };
  return { listing, complete: built.complete };
}

function listingFor(
  key: string,
  build: () => Promise<BuiltListing>
): Promise<Listing> {
  const cached = listings.get(key);
  if (cached) return Promise.resolve(cached);
  const pending = inflight.get(key);
  if (pending) {
    if (!pending.invalidated.size) return pending.result;
    // A caller arriving after a write may share this read only if the
    // invalidated series turns out to belong to another listing.
    // Never start a retry with a client from a previous connection.
    const joinedAt = generation;
    return pending.result.then((listing) =>
      joinedAt === generation && intersects(pending.invalidated, listing)
        ? listingFor(key, build)
        : listing
    );
  }
  const invalidated = new Set<number>();
  const result = buildListing(build)
    .then(({ listing, complete }) => {
      if (
        inflight.get(key)?.result === result &&
        complete &&
        !intersects(invalidated, listing)
      )
        listings.set(key, listing);
      return listing;
    })
    .finally(() => {
      if (inflight.get(key)?.result === result) inflight.delete(key);
    });
  inflight.set(key, { result, invalidated });
  return result;
}

function intersects(ids: Set<number>, listing: Listing): boolean {
  for (const id of ids) if (listing.seriesIds.has(id)) return true;
  return false;
}

function encodedBody(
  listing: Listing,
  encoding: "br" | "gzip"
): Promise<Buffer> {
  let pending = listing.encoded.get(encoding);
  if (!pending) {
    pending = compressBody(listing.body, encoding);
    listing.encoded.set(encoding, pending);
    // A failed compression is retried by the next request, not remembered.
    pending.catch(() => {
      if (listing.encoded.get(encoding) === pending)
        listing.encoded.delete(encoding);
    });
  }
  return pending;
}

/**
 * The reply to a library series listing request: `304` when the client
 * already holds it, otherwise the body in the best encoding the client
 * accepts. `build` runs only when no fresh listing is cached under `key`.
 */
export async function librarySeriesListingResponse(
  key: string,
  request: { acceptEncoding?: string; ifNoneMatch?: string },
  build: () => Promise<BuiltListing>
): Promise<Response> {
  const listing = await listingFor(key, build);
  const headers = new Headers({
    ETag: listing.etag,
    "Cache-Control": "no-cache",
  });
  if (etagMatches(request.ifNoneMatch, listing.etag))
    return new Response(null, { status: 304, headers });
  headers.set("Content-Type", "application/json; charset=UTF-8");
  let body = listing.body;
  if (worthCompressing(listing.body)) {
    headers.set("Vary", "Accept-Encoding");
    const encoding = negotiateEncoding(request.acceptEncoding);
    if (encoding) {
      body = await encodedBody(listing, encoding);
      headers.set("Content-Encoding", encoding);
    }
  }
  headers.set("Content-Length", String(body.length));
  return new Response(toUint8Array(body), { status: 200, headers });
}
