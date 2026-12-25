import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after } from "node:test";

/**
 * A data folder for one test file, removed when the file is done. Import this
 * first: the database module reads HTOSHO_DATA_DIR when it loads.
 */
export const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-test-"));
process.env.HTOSHO_DATA_DIR = dataDir;

let closeDb: (() => void) | undefined;
after(async () => {
  ({ closeDb } = await import("../../src/db/index.js"));
});
// On exit rather than in after(): a test file's own hooks may still use the
// database, and Windows can't remove a folder with an open file in it.
process.once("exit", () => {
  closeDb?.();
  try {
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  } catch {
    // Left for the system to clear: a test may still hold a file open.
  }
});
