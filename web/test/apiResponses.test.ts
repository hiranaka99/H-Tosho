import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { authStatus, login } from "../src/lib/api/auth.js";
import { ApiError } from "../src/lib/api/core.js";
import { unifiedSearchStream } from "../src/lib/api/doujin.js";
import { duplicateCheckOf, startDownload } from "../src/lib/api/downloads.js";
import { fieldPolicy } from "../src/lib/api/fieldPolicy.js";
import { watchedSearchSummaries } from "../src/lib/api/following.js";
import { jobs } from "../src/lib/api/jobs.js";
import { kavitaStatus, librarySeries } from "../src/lib/api/libraries.js";
import { recommendations } from "../src/lib/api/recommendations.js";
import { identify, series } from "../src/lib/api/series.js";

const originalFetch = globalThis.fetch;
const originalWindow = globalThis.window;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalWindow === undefined) {
    Reflect.deleteProperty(globalThis, "window");
  } else {
    globalThis.window = originalWindow;
  }
  Reflect.deleteProperty(globalThis, "htoshoAuthPromise");
});

test("shelves and detailed matches validate the same match fields with distinct IDs", async () => {
  const identity = {
    id: 5,
    name: "Books",
    libraryId: 7,
    slug: "books",
    bookCount: 1,
  };
  const fields = {
    status: "matched",
    confirmed: true,
    providerId: null,
    matchScore: 0.9,
  };
  const shelf = { ...identity, ...fields };
  const match = { kavitaSeriesId: 5, ...fields };
  const detail = { series: identity, match, metadata: null, kavita: null };
  globalThis.fetch = async () => Response.json([shelf]);
  assert.deepEqual(await librarySeries(7), [shelf]);
  globalThis.fetch = async () => Response.json(detail);
  assert.deepEqual(await series(5), detail);
  for (const invalid of [{ confirmed: null }, { matchScore: "0.9" }]) {
    globalThis.fetch = async () => Response.json([{ ...shelf, ...invalid }]);
    await assert.rejects(librarySeries(7), ApiError);
    globalThis.fetch = async () =>
      Response.json({ ...detail, match: { ...match, ...invalid } });
    await assert.rejects(series(5), ApiError);
  }
});

test("a reply that matches its contract reaches the caller", async () => {
  globalThis.fetch = async () =>
    Response.json({
      setupRequired: false,
      authenticated: true,
      username: "a",
      doujinFeatures: "off",
    });
  assert.deepEqual(await authStatus(), {
    setupRequired: false,
    authenticated: true,
    username: "a",
    doujinFeatures: "off",
  });
});

test("a session with an unknown doujinshi choice cannot open the app", async () => {
  globalThis.fetch = async () =>
    Response.json({
      setupRequired: false,
      authenticated: true,
      username: "a",
      doujinFeatures: "yes",
    });
  await assert.rejects(authStatus(), ApiError);
});

test("a reply that breaks its contract fails as an ApiError naming the field", async () => {
  // e.g. a browser still running an older bundle against an updated server
  globalThis.fetch = async () =>
    Response.json({
      setupRequired: false,
      authenticated: "yes",
      username: "a",
    });
  await assert.rejects(
    () => authStatus(),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 200 &&
      /unexpected response/i.test(error.message) &&
      error.details.field === "authenticated"
  );
});

/** A fetch that refuses every request with `body` as a 409. */
const refusal = (body: unknown) => async () =>
  Response.json(body, { status: 409 });

/** The error a download start fails with. */
const startError = () =>
  startDownload({ source: "hitomi", galleryId: "1" }).then(
    () => assert.fail("expected a refusal"),
    (error: unknown) => error
  );

test("a duplicate refusal hands back its report, and an unreadable one none", async () => {
  const report = {
    error: "possible-duplicate",
    reports: [
      { source: "hitomi", galleryId: "1", title: "A gallery", matches: [] },
    ],
    warnings: [],
  };
  globalThis.fetch = refusal(report);
  assert.deepEqual(
    duplicateCheckOf(await startError())?.reports,
    report.reports
  );

  globalThis.fetch = refusal({ ...report, reports: "not a list" });
  assert.equal(duplicateCheckOf(await startError()), null);

  globalThis.fetch = refusal({ ...report, error: "already-queued" });
  assert.equal(duplicateCheckOf(await startError()), null);
});

test("bodyless GET requests omit Content-Type while JSON mutations include it", async () => {
  const seenHeaders: Headers[] = [];
  globalThis.fetch = async (_input, init) => {
    seenHeaders.push(new Headers(init?.headers));
    return Response.json([]);
  };

  await jobs();
  assert.equal(seenHeaders[0]?.get("content-type"), null);

  globalThis.fetch = async (_input, init) => {
    seenHeaders.push(new Headers(init?.headers));
    return Response.json({ id: 1, status: "queued" });
  };
  await startDownload({ source: "hitomi", galleryId: "1" });
  assert.equal(seenHeaders[1]?.get("content-type"), "application/json");
});

test("GET requests forward AbortSignal directly or via { signal } and compose default timeout", async () => {
  const signals: (AbortSignal | null | undefined)[] = [];
  globalThis.fetch = async (_input, init) => {
    signals.push(init?.signal);
    return Response.json([]);
  };

  // Default timeout signal attached even when caller omits options.
  await jobs();
  assert.ok(signals[0] instanceof AbortSignal);
  assert.equal(signals[0]?.aborted, false);

  // Direct AbortSignal and TanStack { signal } both cancel the forwarded signal.
  const directAc = new AbortController();
  await jobs(directAc.signal);
  assert.ok(signals[1] instanceof AbortSignal);
  directAc.abort(new Error("cancelled direct"));
  assert.equal(signals[1]?.aborted, true);

  const optsAc = new AbortController();
  await librarySeries(7, { signal: optsAc.signal });
  assert.ok(signals[2] instanceof AbortSignal);
  optsAc.abort(new Error("cancelled opts"));
  assert.equal(signals[2]?.aborted, true);
});

test("suppressUnauthorized suppresses htosho:unauthorized on 401 while still rejecting", async () => {
  let unauthorizedEvents = 0;
  (globalThis as unknown as { window: unknown }).window = {
    dispatchEvent: (event: Event) => {
      if (event.type === "htosho:unauthorized") unauthorizedEvents++;
      return true;
    },
  };
  globalThis.fetch = async () =>
    Response.json({ error: "Authentication required" }, { status: 401 });

  await assert.rejects(
    () => jobs({ suppressUnauthorized: true }),
    (error: unknown) => error instanceof ApiError && error.status === 401
  );
  assert.equal(unauthorizedEvents, 0);

  await assert.rejects(
    () => jobs(),
    (error: unknown) => error instanceof ApiError && error.status === 401
  );
  assert.equal(unauthorizedEvents, 1);
});

test("authStatus consumes window.htoshoAuthPromise once and falls back to fetch after or on error", async () => {
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls++;
    return Response.json({
      setupRequired: false,
      authenticated: false,
      username: null,
      doujinFeatures: null,
    });
  };

  (globalThis as Record<string, unknown>).htoshoAuthPromise = Promise.resolve(
    Response.json({
      setupRequired: false,
      authenticated: true,
      username: "admin",
      doujinFeatures: "on",
    })
  );

  const first = await authStatus();
  assert.deepEqual(first, {
    setupRequired: false,
    authenticated: true,
    username: "admin",
    doujinFeatures: "on",
  });
  assert.equal(fetchCalls, 0);
  assert.equal(
    (globalThis as Record<string, unknown>).htoshoAuthPromise,
    undefined
  );

  // Subsequent call uses normal fetch.
  const second = await authStatus();
  assert.equal(second.authenticated, false);
  assert.equal(fetchCalls, 1);

  // Contract violation in bootstrap promise is still caught by checkedReply.
  (globalThis as Record<string, unknown>).htoshoAuthPromise = Promise.resolve(
    Response.json({
      setupRequired: false,
      authenticated: "bad",
      username: null,
    })
  );
  await assert.rejects(
    () => authStatus(),
    (error: unknown) =>
      error instanceof ApiError && error.details.field === "authenticated"
  );

  // Rejected bootstrap promise falls back cleanly to fetch.
  (globalThis as Record<string, unknown>).htoshoAuthPromise = Promise.reject(
    new Error("network fail")
  );
  const third = await authStatus();
  assert.equal(third.authenticated, false);
  assert.equal(fetchCalls, 2);
});

test("the slim watch listing asks the server to leave out latest finds", async () => {
  const requested: string[] = [];
  globalThis.fetch = async (input) => {
    requested.push(String(input));
    return Response.json([]);
  };
  assert.deepEqual(await watchedSearchSummaries(), []);
  assert.deepEqual(requested, ["/api/watched-searches?includeResults=false"]);
});

test("every API request names the web app, including sign-in and the streamed search", async () => {
  const sent: string[] = [];
  globalThis.fetch = async (input, init) => {
    if (new Headers(init?.headers).get("X-H-Tosho-Web-App"))
      sent.push(`${init?.method ?? "GET"} ${String(input)}`);
    return Response.json({ error: "No" }, { status: 400 });
  };
  await assert.rejects(login("owner", "correct horse"));
  await assert.rejects(unifiedSearchStream("query", "default", () => {}));
  await assert.rejects(identify(5));
  await assert.rejects(fieldPolicy(5));
  await assert.rejects(kavitaStatus());
  await assert.rejects(recommendations());
  await assert.rejects(series(5));
  assert.deepEqual(sent, [
    "POST /api/auth/login",
    "POST /api/doujin/search/unified",
    "POST /api/series/5/identify",
    "POST /api/series/5/field-locks",
    "POST /api/kavita/status",
    "POST /api/recommendations",
    "GET /api/series/5",
  ]);
});

test("restart polling accepts a rolled-back server's idle or signed-out reply without caching", async () => {
  const { updateRestarted } = await import("../src/lib/api/appUpdates.js");
  for (const [status, phase, expected] of [
    [200, "idle", true],
    [401, null, true],
    [503, "idle", false],
    [200, "restarting", false],
  ] as const) {
    globalThis.fetch = async (url, options) => {
      assert.equal(url, "/api/app-update/status");
      assert.equal(options?.cache, "no-store");
      assert.equal(options?.credentials, "same-origin");
      return Response.json({ progress: { phase } }, { status });
    };
    assert.equal(await updateRestarted(), expected);
  }
});
