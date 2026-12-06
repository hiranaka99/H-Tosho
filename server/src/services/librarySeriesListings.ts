import { createHash } from "node:crypto";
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
 * Library series listings (`/kavita/libraries/:id/series`) kept for a few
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
  expiresAt: number;
  encoded: Map<"br" | "gzip", Promise<Buffer>>;
}

const listings = new Map<string, Listing>();
/** Builds in progress, so concurrent requests for one listing share one fan-out. */
const inflight = new Map<string, Promise<Listing>>();
/** Bumped by every invalidation, so a build that started before a write is never kept. */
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
 * when no ids are given. Builds already in progress are not kept either.
 */
export function invalidateLibrarySeriesListings(
  seriesIds?: Iterable<number>
): void {
  generation++;
  inflight.clear();
  if (seriesIds === undefined) {
    listings.clear();
    return;
  }
  const ids = [...seriesIds];
  for (const [key, listing] of listings)
    if (ids.some((id) => listing.seriesIds.has(id))) listings.delete(key);
}

function cachedListing(key: string): Listing | undefined {
  const listing = listings.get(key);
  if (!listing) return undefined;
  listings.delete(key);
  if (listing.expiresAt <= Date.now()) return undefined;
  listings.set(key, listing);
  return listing;
}

function remember(key: string, listing: Listing): void {
  listings.delete(key);
  for (const oldest of listings.keys()) {
    if (listings.size < MAX_LISTINGS) break;
    listings.delete(oldest);
  }
  listings.set(key, listing);
}

async function buildListing(
  key: string,
  build: () => Promise<BuiltListing>
): Promise<Listing> {
  const startedAt = generation;
  const built = await build();
  const body = Buffer.from(built.json);
  const listing: Listing = {
    body,
    etag: `W/"${body.length.toString(36)}-${createHash("sha1").update(body).digest("base64url").slice(0, 22)}"`,
    seriesIds: new Set(built.seriesIds),
    expiresAt: Date.now() + TTL_MS,
    encoded: new Map(),
  };
  if (built.complete && generation === startedAt) remember(key, listing);
  return listing;
}

function listingFor(
  key: string,
  build: () => Promise<BuiltListing>
): Promise<Listing> {
  const cached = cachedListing(key);
  if (cached) return Promise.resolve(cached);
  let pending = inflight.get(key);
  if (!pending) {
    const started = buildListing(key, build).finally(() => {
      if (inflight.get(key) === started) inflight.delete(key);
    });
    pending = started;
    inflight.set(key, pending);
  }
  return pending;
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
