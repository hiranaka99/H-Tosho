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

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-database-maintenance-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, initDb, startDatabaseMaintenance } =
  await import("../src/db/index.js");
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
