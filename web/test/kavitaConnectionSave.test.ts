import assert from "node:assert/strict";
import { test } from "node:test";
import { QueryClient } from "@tanstack/react-query";
import type { KavitaStatus } from "../src/lib/api/libraries.js";
import { applyKavitaConnectionSave } from "../src/lib/kavitaConnectionSave.js";

const savedStatus: KavitaStatus = {
  configured: true,
  baseUrl: "https://a.test",
  hasApiKey: true,
  version: "0.8.0.0",
  apiVersion: "0.8.9",
  error: null,
};

/** A client holding the saved status, one Kavita library list and local Tasks and logs. */
function seeded(): QueryClient {
  const qc = new QueryClient();
  qc.setQueryData(["kavita-status"], savedStatus);
  qc.setQueryData(["libraries"], [{ id: 7, name: "Manga" }]);
  qc.setQueryData(["jobs"], [{ id: 1 }]);
  qc.setQueryData(["job", 1], { job: { id: 1 }, logs: [] });
  qc.setQueryData(["logs"], [{ id: 1 }]);
  return qc;
}

const connected = {
  saved: true,
  connected: true,
  test: "Connected (Kavita 0.9.1.0)",
  canRestore: false,
  version: "0.9.1.0",
  error: null,
  previousBaseUrl: "https://a.test",
};

const invalidated = (qc: QueryClient, key: readonly unknown[]) =>
  qc.getQueryCache().find({ queryKey: key, exact: true })?.state.isInvalidated;

test("an Auth Key change at the same address keeps Kavita data and refreshes it in the background", async () => {
  const qc = seeded();
  await applyKavitaConnectionSave(qc, {
    previous: savedStatus,
    saved: { baseUrl: "https://a.test/", apiKey: "rotated" },
    result: connected,
  });
  assert.deepEqual(qc.getQueryData(["libraries"]), [{ id: 7, name: "Manga" }]);
  assert.equal(invalidated(qc, ["libraries"]), true);
  assert.deepEqual(qc.getQueryData(["jobs"]), [{ id: 1 }]);
  assert.equal(invalidated(qc, ["jobs"]), false);
  assert.equal(invalidated(qc, ["job", 1]), false);
  assert.equal(invalidated(qc, ["logs"]), false);
});

test("a change to another server address drops the old server's Kavita data but keeps local Tasks and logs", async () => {
  const qc = seeded();
  await applyKavitaConnectionSave(qc, {
    previous: savedStatus,
    saved: { baseUrl: "https://b.test", apiKey: "other" },
    result: connected,
  });
  assert.equal(qc.getQueryData(["libraries"]), undefined);
  assert.deepEqual(qc.getQueryData(["jobs"]), [{ id: 1 }]);
  assert.deepEqual(qc.getQueryData(["job", 1]), { job: { id: 1 }, logs: [] });
  assert.deepEqual(qc.getQueryData(["logs"]), [{ id: 1 }]);
  assert.equal(invalidated(qc, ["jobs"]), false);
});

test("the save result becomes the Kavita status without refetching it", async () => {
  const qc = seeded();
  await applyKavitaConnectionSave(qc, {
    previous: savedStatus,
    saved: { baseUrl: "https://b.test", apiKey: "other" },
    result: connected,
  });
  assert.deepEqual(qc.getQueryData(["kavita-status"]), {
    configured: true,
    baseUrl: "https://b.test",
    hasApiKey: true,
    version: "0.9.1.0",
    error: null,
  });
  assert.equal(invalidated(qc, ["kavita-status"]), false);
});

test("a failed save test becomes the Kavita status error", async () => {
  const qc = seeded();
  await applyKavitaConnectionSave(qc, {
    previous: savedStatus,
    saved: { baseUrl: "https://a.test", apiKey: "" },
    result: {
      saved: true,
      connected: false,
      test: "Saved, but connection test failed: Unauthorized",
      canRestore: true,
      version: null,
      error: "Unauthorized",
      previousBaseUrl: "https://a.test",
    },
  });
  const status = qc.getQueryData<KavitaStatus>(["kavita-status"]);
  assert.equal(status?.version, null);
  assert.equal(status?.error, "Unauthorized");
  assert.equal(status?.hasApiKey, true);
});

test("an Auth Key change saved before the status loaded still keeps Kavita data", async () => {
  const qc = seeded();
  qc.removeQueries({ queryKey: ["kavita-status"] });
  await applyKavitaConnectionSave(qc, {
    previous: undefined,
    saved: { baseUrl: "https://a.test", apiKey: "rotated" },
    result: connected,
  });
  assert.deepEqual(qc.getQueryData(["libraries"]), [{ id: 7, name: "Manga" }]);
  assert.equal(invalidated(qc, ["libraries"]), true);
});

test("an address the status still shows is not trusted over the one the save replaced", async () => {
  const qc = seeded();
  await applyKavitaConnectionSave(qc, {
    previous: savedStatus,
    saved: { baseUrl: "https://a.test", apiKey: "rotated" },
    result: { ...connected, previousBaseUrl: "https://b.test" },
  });
  assert.equal(qc.getQueryData(["libraries"]), undefined);
});

test("an Auth Key change at the same address keeps the status' API version", async () => {
  const qc = seeded();
  await applyKavitaConnectionSave(qc, {
    previous: savedStatus,
    saved: { baseUrl: "https://a.test", apiKey: "rotated" },
    result: connected,
  });
  assert.equal(
    qc.getQueryData<KavitaStatus>(["kavita-status"])?.apiVersion,
    "0.8.9"
  );
});

test("a replacement installation at the same address drops cached Kavita records", async () => {
  const qc = seeded();
  const result = { ...connected, installationChanged: true };
  qc.setQueryData(["home-updates"], ["old"]);
  await applyKavitaConnectionSave(qc, {
    previous: savedStatus,
    saved: { baseUrl: "https://a.test", apiKey: "other" },
    result,
  });
  assert.equal(qc.getQueryData(["libraries"]), undefined);
  assert.equal(qc.getQueryData(["home-updates"]), undefined);
});
