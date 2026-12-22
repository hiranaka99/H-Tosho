import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import Database from "better-sqlite3";
import { readJson } from "./helpers/json.js";
import { asWebApp } from "./helpers/webApp.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-notice-"));
process.env.HTOSHO_DATA_DIR = dataDir;
delete process.env.DO_NOT_TRACK;
const { closeDb, initDb } = await import("../src/db/index.js");
const { createApp } = await import("../src/app.js");
const { reportUsage, USAGE_REPORT_FILE } =
  await import("../src/services/usageReport.js");

afterEach(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

const account = { username: "reader", password: "example password" };
async function signIn(action = "setup") {
  const app = asWebApp(createApp({ webDist: null }));
  const response = await app.request(`/api/auth/${action}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(account),
  });
  const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
  assert.ok(cookie);
  const headers = { cookie, "content-type": "application/json" };
  return {
    settings: async () =>
      readJson(await app.request("/api/settings", { headers })),
    put: (name: string, body: unknown) =>
      app.request(`/api/settings/${name}`, {
        method: "PUT",
        headers,
        body: JSON.stringify(body),
      }),
  };
}

test("a new install waits for Home to show the notice, even after setup and a restart", async () => {
  initDb();
  let reports = 0;
  const check = () =>
    reportUsage({
      fetch: async () => {
        reports++;
        return new Response(null, { status: 204 });
      },
    });
  await check();
  assert.equal(reports, 0);
  const owner = await signIn();
  assert.equal((await owner.settings()).showUsageNotice, true);
  closeDb();
  initDb();
  await check();
  assert.equal(reports, 0);
  assert.equal(fs.existsSync(USAGE_REPORT_FILE), false);
  assert.equal(
    (await owner.put("usage-notice", { action: "shown" })).status,
    200
  );
  assert.equal((await owner.settings()).showUsageNotice, true);
  await check();
  assert.equal(reports, 1);
});

test("dismissing on one device survives a late shown request and a restart without turning reports off", async () => {
  initDb();
  const first = await signIn();
  const second = await signIn("login");
  assert.equal(
    (await first.put("usage-notice", { action: "dismiss" })).status,
    200
  );
  await second.put("usage-notice", { action: "shown" });
  closeDb();
  initDb();
  const settings = await second.settings();
  assert.equal(settings.showUsageNotice, false);
  assert.equal(settings.sendUsageData, true);
});

test("DO_NOT_TRACK suppresses the setup line and Home notice without counting either as shown", async () => {
  initDb();
  const app = asWebApp(createApp({ webDist: null }));
  const setup = async () => readJson(await app.request("/api/auth/status"));
  process.env.DO_NOT_TRACK = "1";
  try {
    assert.equal((await setup()).showUsageNotice, false);
    const owner = await signIn();
    assert.equal((await owner.settings()).showUsageNotice, false);
    await owner.put("usage-notice", { action: "shown" });
  } finally {
    delete process.env.DO_NOT_TRACK;
  }
  const owner = await signIn("login");
  assert.equal((await owner.settings()).showUsageNotice, true);
  assert.equal(
    await reportUsage({ fetch: async () => new Response() }),
    "not_due"
  );
});

test("turning reports off hides the notice for good, even when re-enabled on another device", async () => {
  initDb();
  const first = await signIn();
  const second = await signIn("login");
  assert.equal((await first.put("usage-data", { enabled: false })).status, 200);
  assert.equal((await second.settings()).showUsageNotice, false);
  assert.equal((await second.put("usage-data", { enabled: true })).status, 200);
  assert.equal((await first.settings()).showUsageNotice, false);
});

test("upgrading keeps reports running while Home still offers the notice", async () => {
  initDb();
  await signIn();
  closeDb();
  const old = new Database(path.join(dataDir, "htosho.db"));
  old.exec("DELETE FROM schema_migrations WHERE version >= 39");
  old.close();
  initDb();
  assert.equal(
    await reportUsage({
      fetch: async () => new Response(null, { status: 204 }),
    }),
    "sent"
  );
  const owner = await signIn("login");
  assert.equal((await owner.settings()).showUsageNotice, true);
});
