import "./helpers/dataDir.js";
import assert from "node:assert/strict";
import { test } from "node:test";

const { initDb } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
const { api: doujinApi } = await import("../src/routes/api/doujin.js");
const { api: settingsApi } = await import("../src/routes/api/settings.js");
const {
  getPollIntervalHours,
  getProviderSettings,
  setDoujinFeatures,
  setPollIntervalHours,
} = await import("../src/services/settings.js");

initDb();
setDoujinFeatures(true);

const send = (method: string, body: unknown): RequestInit => ({
  method,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(body),
});

test("a unified search whose query is not text is rejected as a bad request", async () => {
  const res = await doujinApi.request(
    "/doujin/search/unified",
    send("POST", { query: 5 })
  );
  assert.equal(res.status, 400);
});

test("a unified search whose cursor is not text is rejected as a bad request", async () => {
  const res = await doujinApi.request(
    "/doujin/search/unified",
    send("POST", { cursor: 5 })
  );
  assert.equal(res.status, 400);
});

test("a provider update sent as a list instead of an object is rejected", async () => {
  const before = getProviderSettings().anilist;
  const res = await settingsApi.request(
    "/providers/anilist",
    send("PUT", [true])
  );
  assert.equal(res.status, 400);
  assert.deepEqual(getProviderSettings().anilist, before);
});

test("malformed bodies are client errors, never 500s or silent resets", async () => {
  setPollIntervalHours(12);
  const routes: [string, string][] = [
    ["POST", "/downloads"],
    ["POST", "/downloads/library-matches"],
    ["POST", "/downloads/duplicates"],
    ["POST", "/doujin/search"],
    ["POST", "/doujin/gallery"],
    ["POST", "/jobs"],
    ["POST", "/kavita/connection"],
    ["POST", "/kavita/connection/test"],
    ["PUT", "/settings/poll-interval"],
    ["PUT", "/settings/watched-search-interval"],
    ["PUT", "/providers/anilist"],
    ["PUT", "/libraries/1/override"],
  ];
  for (const [method, url] of routes) {
    const response = await api.request(url, {
      method,
      headers: { "content-type": "application/json" },
      body: "null",
    });
    assert.ok(
      response.status < 500,
      `${method} ${url} answered ${response.status}`
    );
  }
  assert.equal(
    getPollIntervalHours(),
    12,
    "a null body must not disable background scans"
  );

  const badCredentials = await api.request(
    "/providers/anilist",
    send("PUT", { credentials: "secret" })
  );
  assert.equal(badCredentials.status, 400);
  for (const body of [{ baseUrl: 5 }, { baseUrl: "http://kavita", apiKey: 5 }])
    assert.equal(
      (await api.request("/kavita/connection/test", send("POST", body))).status,
      400,
      "a connection test whose address or key is not text is a client error"
    );
});
