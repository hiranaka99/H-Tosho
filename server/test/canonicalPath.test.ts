import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { canonicalPathAsync } from "../src/lib/paths.js";
import { archiveResourceAsync } from "../src/lib/mutations.js";

test("canonicalPathAsync spells paths as the filesystem does", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-canonical-"));
  const dir = path.join(root, "Series Folder");
  fs.mkdirSync(dir);
  const onDisk = fs.realpathSync.native(dir);
  assert.equal(await canonicalPathAsync(dir), onDisk);
  const missing = path.join(root, "missing folder");
  assert.equal(await canonicalPathAsync(missing), missing);
  if (process.platform === "win32")
    assert.equal(
      await canonicalPathAsync(path.join(root, "SERIES FOLDER")),
      onDisk
    );
});

test("an archive resource keeps one identity whether or not it exists yet, also below a link", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-resource-"));
  const real = path.join(root, "real");
  const link = path.join(root, "link");
  fs.mkdirSync(real);
  fs.symlinkSync(real, link, process.platform === "win32" ? "junction" : "dir");
  const direct = path.join(real, "Series", "Chapter.cbz");
  const through = path.join(link, "Series", "Chapter.cbz");

  // Not published yet: neither the archive nor its folder exists.
  const unpublished = await archiveResourceAsync(direct);
  assert.equal(await archiveResourceAsync(through), unpublished);

  fs.mkdirSync(path.dirname(direct));
  fs.writeFileSync(direct, "");
  for (const file of [direct, through])
    assert.equal(await archiveResourceAsync(file), unpublished);
});
