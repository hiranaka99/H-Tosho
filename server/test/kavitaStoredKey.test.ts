import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-kavita-stored-key-")
);
const { initDb } = await import("../src/db/index.js");
const { getKavitaConnection, setKavitaConnection } =
  await import("../src/services/settings.js");
const { api } = await import("../src/routes/api.js");
initDb();

const SAVED = "https://saved.test";
const OTHER = "https://other.test";

const originalFetch = globalThis.fetch;
/** Every request sent to a Kavita address: its origin and the key it carried. */
let sent: { origin: string; key: string | null }[] = [];
/** Addresses where Kavita refuses the key. */
let refusing: string[] = [];

globalThis.fetch = async (input, init) => {
  const request = new Request(input, init);
  const { origin, pathname } = new URL(request.url);
  sent.push({ origin, key: request.headers.get("x-api-key") });
  if (refusing.includes(origin))
    return new Response("unauthorized", { status: 401 });
  if (pathname === "/api/Server/server-info-slim")
    return Response.json({ kavitaVersion: "0.9.1.0" });
  if (pathname === "/api/Account") return Response.json({ roles: ["Admin"] });
  return new Response("not found", { status: 404 });
};
after(() => {
  globalThis.fetch = originalFetch;
});

beforeEach(() => {
  setKavitaConnection({ baseUrl: SAVED, apiKey: "stored-key" });
  sent = [];
  refusing = [];
});

async function post(route: string, body?: unknown) {
  const response = await api.request(route, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return {
    status: response.status,
    reply: (await response.json()) as Record<string, unknown>,
  };
}

for (const [name, body] of [
  ["no key", { baseUrl: OTHER }],
  ["a blank key", { baseUrl: OTHER, apiKey: "  " }],
  ["another port and no key", { baseUrl: `${SAVED}:5000`, apiKey: "" }],
  ["plain HTTP and no key", { baseUrl: "http://saved.test", apiKey: "" }],
] as const)
  test(`saving a different Kavita address with ${name} is refused without a request to it`, async () => {
    const { status, reply } = await post("/kavita/connection", body);
    assert.equal(status, 400);
    assert.match(String(reply.error), /Enter the Auth Key/);
    assert.deepEqual(sent, []);
    assert.deepEqual(getKavitaConnection(), {
      baseUrl: SAVED,
      apiKey: "stored-key",
    });
  });

test("testing a different Kavita address without a key sends no request to it", async () => {
  const { reply } = await post("/kavita/connection/test", { baseUrl: OTHER });
  assert.equal(reply.connected, false);
  assert.deepEqual(sent, []);
});

test("saving the same address without a key keeps the stored one", async () => {
  const { status, reply } = await post("/kavita/connection", {
    baseUrl: `${SAVED}/`,
    apiKey: "",
  });
  assert.equal(status, 200);
  assert.equal(reply.connected, true);
  assert.equal(getKavitaConnection().apiKey, "stored-key");
  assert.deepEqual(
    new Set(sent.map(({ key }) => key)),
    new Set(["stored-key"])
  );
});

test("the previous connection is restored after a failed save without its key", async () => {
  refusing = [OTHER];
  const saved = await post("/kavita/connection", {
    baseUrl: OTHER,
    apiKey: "other-key",
    sameServer: false,
  });
  assert.deepEqual(
    [saved.reply.connected, saved.reply.canRestore],
    [false, true]
  );
  // The new address only ever saw the key entered for it.
  assert.deepEqual(
    new Set(sent.map(({ origin, key }) => `${origin} ${key}`)),
    new Set([`${OTHER} other-key`])
  );

  const restored = await post("/kavita/connection/restore");
  assert.equal(restored.status, 200);
  assert.deepEqual(getKavitaConnection(), {
    baseUrl: SAVED,
    apiKey: "stored-key",
  });
  sent = [];
  await api.request("/kavita/status");
  assert.deepEqual(
    new Set(sent.map(({ origin, key }) => `${origin} ${key}`)),
    new Set([`${SAVED} stored-key`])
  );
});
