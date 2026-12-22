/**
 * The daily database maintenance: the retention sweep, then the pruning of the
 * modules that own their tables, which may wait on library storage.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { until } from "./helpers/waiting.js";
import { asWebApp } from "./helpers/webApp.js";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-database-maintenance-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, getDb, initDb, schema, startDatabaseMaintenance } =
  await import("../src/db/index.js");
const { createApp } = await import("../src/app.js");
initDb();

after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("the daily maintenance reports a module's pruning that fails after waiting", async (t) => {
  const warn = t.mock.method(console, "warn", () => {});
  const failure = new Error("The library share could not be read");
  const stop = startDatabaseMaintenance(async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    throw failure;
  }, 10);
  try {
    await until(() => warn.mock.callCount() > 0, "the failure to be reported");
  } finally {
    stop();
  }
  assert.deepEqual(warn.mock.calls[0].arguments, [
    "[h-tosho] database retention sweep failed:",
    failure,
  ]);
});

const storedSessions = () =>
  getDb().select().from(schema.authSessions).all().length;

// The frozen clock keeps `until` from giving up, so the test has its own limit.
test(
  "a session is refused after 30 days, and the daily maintenance removes it",
  { timeout: 10_000 },
  async (t) => {
    const day = 86_400_000;
    const signedInAt = Date.parse("2026-12-01T00:00:00Z");
    t.mock.timers.enable({ apis: ["Date"], now: signedInAt });
    const app = asWebApp(createApp({ webDist: null }));
    const sessionFrom = async (url: string) => {
      const response = await app.request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username: "owner", password: "correct horse" }),
      });
      const cookie = response.headers.get("set-cookie")?.split(";", 1)[0];
      assert.ok(cookie);
      return cookie;
    };
    const statusWith = async (cookie: string) =>
      (await app.request("/api/health", { headers: { cookie } })).status;

    const first = await sessionFrom("/api/auth/setup");
    t.mock.timers.setTime(signedInAt + 10 * day);
    const second = await sessionFrom("/api/auth/login");
    t.mock.timers.setTime(signedInAt + 30 * day - 1000);
    assert.equal(await statusWith(first), 200);
    t.mock.timers.setTime(signedInAt + 30 * day);
    assert.equal(await statusWith(first), 401);
    assert.equal(await statusWith(second), 200);

    assert.equal(storedSessions(), 2);
    const stop = startDatabaseMaintenance(undefined, 10);
    try {
      await until(
        () => storedSessions() < 2,
        "the expired session to be removed"
      );
    } finally {
      stop();
    }
    assert.equal(storedSessions(), 1);
    assert.equal(await statusWith(second), 200);
  }
);
