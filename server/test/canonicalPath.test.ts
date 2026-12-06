import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { canonicalPath, canonicalPathAsync } from "../src/lib/paths.js";

test("canonicalPathAsync spells paths as the filesystem does, like canonicalPath", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-canonical-"));
  const dir = path.join(root, "Series Folder");
  fs.mkdirSync(dir);
  const candidates = [
    dir,
    path.join(root, "missing folder"),
    // On Windows, a different letter case resolves to the name on disk.
    path.join(root, "SERIES FOLDER"),
  ];
  for (const value of candidates)
    assert.equal(await canonicalPathAsync(value), canonicalPath(value));
  if (process.platform === "win32")
    assert.equal(
      await canonicalPathAsync(path.join(root, "SERIES FOLDER")),
      fs.realpathSync.native(dir)
    );
});
