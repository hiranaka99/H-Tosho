import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { api, ApiError, duplicateCheckOf } from "../src/lib/api.js";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("a reply that matches its contract reaches the caller", async () => {
  globalThis.fetch = async () =>
    Response.json({ setupRequired: false, authenticated: true, username: "a" });
  assert.deepEqual(await api.authStatus(), {
    setupRequired: false,
    authenticated: true,
    username: "a",
  });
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
    () => api.authStatus(),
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
  api.startDownload({ source: "hitomi", galleryId: "1" }).then(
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
