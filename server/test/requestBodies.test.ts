import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-bodies-"));
process.env.HTOSHO_DATA_DIR = dataDir;

const { initDb } = await import("../src/db/index.js");
const { api: doujinApi } = await import("../src/routes/api/doujin.js");
const { api: settingsApi } = await import("../src/routes/api/settings.js");
const { getProviderSettings } = await import("../src/services/settings.js");

initDb();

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
