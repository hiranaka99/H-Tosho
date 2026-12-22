import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-kavita-status-")
);
const { initDb } = await import("../src/db/index.js");
const { setKavitaConnection } = await import("../src/services/settings.js");
const { api } = await import("../src/routes/api.js");
initDb();

const originalFetch = globalThis.fetch;
/** Server-info requests seen by the stubbed Kavita, one per connection test. */
let tests: string[] = [];
let failing = false;

function stubKavita(): void {
  globalThis.fetch = async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/api/Server/server-info-slim")) {
      tests.push(url);
      if (failing) return new Response("unauthorized", { status: 401 });
      return Response.json({ kavitaVersion: "0.9.1.0" });
    }
    if (url.endsWith("/api/Account"))
      return Response.json({ roles: ["Admin"] });
    return new Response("not found", { status: 404 });
  };
}

beforeEach(() => {
  tests = [];
  failing = false;
  stubKavita();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

async function status(): Promise<Record<string, unknown>> {
  const response = await api.request("/kavita/status");
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, unknown>;
}

test("status requests within 30 seconds make one Kavita request", async (t) => {
  setKavitaConnection({ baseUrl: "https://a.test", apiKey: "key" });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const first = await status();
  t.mock.timers.tick(29_000);
  const second = await status();
  assert.equal(tests.length, 1);
  assert.equal(first.version, "0.9.1.0");
  assert.deepEqual(second, first);
  t.mock.timers.tick(2_000);
  await status();
  assert.equal(tests.length, 2);
});

test("concurrent status requests share one Kavita request", async () => {
  setKavitaConnection({ baseUrl: "https://b.test", apiKey: "key" });
  const results = await Promise.all([status(), status(), status()]);
  assert.equal(tests.length, 1);
  for (const result of results) assert.equal(result.version, "0.9.1.0");
});

test("an error result is reused within 30 seconds too", async (t) => {
  setKavitaConnection({ baseUrl: "https://c.test", apiKey: "key" });
  failing = true;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const first = await status();
  assert.equal(first.version, null);
  assert.equal(typeof first.error, "string");
  failing = false;
  t.mock.timers.tick(29_000);
  const second = await status();
  assert.equal(tests.length, 1);
  assert.deepEqual(second, first);
});

async function save(body: {
  baseUrl: string;
  apiKey: string;
  sameServer?: boolean;
}): Promise<Record<string, unknown>> {
  const response = await api.request("/kavita/connection", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  return (await response.json()) as Record<string, unknown>;
}

test("saving a connection tests Kavita once and the next status request reuses that test", async () => {
  setKavitaConnection({ baseUrl: "https://d.test", apiKey: "key" });
  assert.equal((await status()).error, null);
  tests = [];
  const saved = await save({
    baseUrl: "https://d2.test",
    apiKey: "rotated",
    sameServer: false,
  });
  assert.equal(saved.connected, true);
  assert.equal(saved.version, "0.9.1.0");
  const after = await status();
  assert.equal(tests.length, 1);
  assert.equal(after.baseUrl, "https://d2.test");
  assert.equal(after.version, "0.9.1.0");
  assert.equal(after.error, null);
});

test("a failed save test is what the next status request reports, without testing again", async () => {
  setKavitaConnection({ baseUrl: "https://e.test", apiKey: "key" });
  assert.equal((await status()).error, null);
  tests = [];
  failing = true;
  const saved = await save({ baseUrl: "https://e.test", apiKey: "rotated" });
  assert.equal(saved.connected, false);
  assert.equal(saved.version, null);
  const after = await status();
  assert.equal(tests.length, 1);
  assert.equal(after.version, null);
  assert.equal(typeof after.error, "string");
  assert.equal(saved.error, after.error);
});

test("saving unchanged values still runs a fresh test instead of returning a cached result", async (t) => {
  setKavitaConnection({ baseUrl: "https://f.test", apiKey: "key" });
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  failing = true;
  assert.equal(typeof (await status()).error, "string");
  failing = false;
  tests = [];
  t.mock.timers.tick(5_000);
  const saved = await save({ baseUrl: "https://f.test", apiKey: "key" });
  assert.equal(tests.length, 1);
  assert.equal(saved.connected, true);
  assert.equal((await status()).error, null);
  assert.equal(tests.length, 1);
});

test("with Kavita not configured, status answers without any Kavita request", async () => {
  setKavitaConnection({ baseUrl: "", apiKey: "" });
  let requests = 0;
  globalThis.fetch = async () => {
    requests += 1;
    return new Response("unexpected", { status: 500 });
  };
  assert.deepEqual(await status(), {
    configured: false,
    baseUrl: "",
    hasApiKey: false,
  });
  assert.deepEqual(await status(), {
    configured: false,
    baseUrl: "",
    hasApiKey: false,
  });
  assert.equal(requests, 0);
});

test("a saved connection reports the address it replaced", async () => {
  setKavitaConnection({ baseUrl: "https://g.test", apiKey: "key" });
  const saved = await save({ baseUrl: "https://h.test", apiKey: "other" });
  assert.equal(saved.previousBaseUrl, "https://g.test");
});
