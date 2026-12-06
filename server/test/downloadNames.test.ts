import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  galleryArchivePath,
  galleryFilesystemName,
  mergeFolderPath,
  sanitizeFilename,
} from "../src/downloader/util.js";

const bytes = (s: string): number => Buffer.byteLength(s, "utf8");

test("a long Japanese title becomes a gallery name that fits 255 bytes with its .cbz extension", () => {
  const name = galleryFilesystemName("あ".repeat(120), "hitomi", "123456");
  assert.ok(bytes(`${name}.cbz`) <= 255, `${bytes(`${name}.cbz`)} bytes`);
  assert.ok(name.endsWith(" [hitomi-123456]"));
  assert.match(name, /^あ+ \[hitomi-123456\]$/);
});

test("a long emoji title is cut between code points, never inside a surrogate pair", () => {
  const name = galleryFilesystemName("😀".repeat(200), "nhentai", "10");
  assert.ok(name.isWellFormed());
  assert.ok(bytes(`${name}.cbz`) <= 255);
  assert.ok(name.endsWith(" [nhentai-10]"));
});

test("names that already fit keep the name the 220-character rule gave them", () => {
  assert.equal(
    galleryFilesystemName("A short title", "hitomi", "1"),
    "A short title [hitomi-1]"
  );
  assert.equal(
    galleryFilesystemName("a".repeat(300), "hitomi", "1"),
    `${"a".repeat(209)} [hitomi-1]`
  );
  assert.equal(sanitizeFilename("x".repeat(300)), "x".repeat(220));
});

test("a long Korean merge folder name fits 255 bytes", () => {
  const name = sanitizeFilename("한".repeat(120), "merged");
  assert.ok(bytes(name) <= 255, `${bytes(name)} bytes`);
  assert.equal(name, "한".repeat(85));
});

// The old 220-character cut could end on half an emoji, which the filesystem
// stores as U+FFFD. The current rule drops the whole emoji instead.
const splitTitle = `${"a".repeat(219)}😀`;

test("a merged series keeps using the folder the old rule created", async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-merge-folder-"));
  assert.equal(
    await mergeFolderPath(base, splitTitle),
    path.join(base, "a".repeat(219))
  );
  const legacy = path.join(base, `${"a".repeat(219)}�`);
  fs.mkdirSync(legacy);
  assert.equal(await mergeFolderPath(base, splitTitle), legacy);
  // Once a folder by the current name exists, it wins.
  fs.mkdirSync(path.join(base, "a".repeat(219)));
  assert.equal(
    await mergeFolderPath(base, splitTitle),
    path.join(base, "a".repeat(219))
  );
});

test("a re-downloaded chapter replaces the archive the old rule wrote", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-archive-name-"));
  const title = `${"a".repeat(208)}😀`;
  assert.equal(
    await galleryArchivePath(dir, title, "hitomi", "1", 3),
    path.join(dir, `ch03 ${"a".repeat(208)} [hitomi-1].cbz`)
  );
  const legacy = path.join(dir, `ch03 ${"a".repeat(208)}� [hitomi-1].cbz`);
  fs.writeFileSync(legacy, "zip");
  assert.equal(await galleryArchivePath(dir, title, "hitomi", "1", 3), legacy);
});
