import assert from "node:assert/strict";
import { test } from "node:test";
import {
  galleryFilesystemName,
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
