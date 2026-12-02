import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-bug-hunt-"));
process.env.HTOSHO_DATA_DIR = dataDir;
const { initDb } = await import("../src/db/index.js");
initDb();
const { parseCommonQuery } = await import("../src/services/unifiedQuery.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { listCbzImages, readComicInfoAndImageCount, readCoverImage } =
  await import("../src/lib/cbz.js");

const parsed = (raw: string) => {
  const { query, error } = parseCommonQuery(raw);
  assert.equal(error, undefined, `${raw} should parse`);
  return query!;
};

describe("unified search: a dash between words", () => {
  it("is a separator, so the word after it is still searched", () => {
    const query = parsed("Sword Art - Extra");
    assert.deepEqual(query.keywords, ["Sword", "Art", "Extra"]);
    assert.deepEqual(query.exclusions, []);
  });

  it("is a separator in every dash form a pasted title uses", () => {
    for (const dash of ["-", "–", "—", "--"]) {
      const query = parsed(`Sword ${dash} Extra`);
      assert.deepEqual(query.keywords, ["Sword", "Extra"], dash);
      assert.deepEqual(query.exclusions, [], dash);
    }
  });

  it("still excludes the term it is attached to", () => {
    const query = parsed('Sword -Extra -"side story" -artist:"two words"');
    assert.deepEqual(query.keywords, ["Sword"]);
    assert.deepEqual(query.exclusions, [
      { namespace: null, value: "Extra" },
      { namespace: null, value: "side story" },
      { namespace: "artist", value: "two words" },
    ]);
  });

  it("does not carry an exclusion from an empty filter to the next word", () => {
    const query = parsed("-artist: Extra");
    assert.deepEqual(query.keywords, ["Extra"]);
    assert.deepEqual(query.exclusions, []);
  });

  it("asks for a query when only dashes were entered", () => {
    assert.equal(parseCommonQuery(" - ").error, "Enter a search query.");
  });
});

describe("archives packed on macOS", () => {
  const firstPage = Buffer.from("FIRST-PAGE-IMAGE");
  const appleDouble = Buffer.from("\x00\x05\x16\x07AppleDouble resource fork");
  const archive = path.join(dataDir, "packed-on-macos.cbz");
  fs.writeFileSync(
    archive,
    buildZip([
      { name: "001.jpg", data: firstPage },
      { name: "002.jpg", data: Buffer.from("SECOND-PAGE-IMAGE") },
      { name: "__MACOSX/._001.jpg", data: appleDouble },
      { name: "__MACOSX/._002.jpg", data: appleDouble },
      { name: "._cover.jpg", data: appleDouble },
    ])
  );

  it("takes the cover from the first real page, not a resource fork", async () => {
    const cover = await readCoverImage(archive);
    assert.ok(cover);
    assert.deepEqual(cover.data, firstPage);
  });

  it("lists and counts only the real pages", async () => {
    assert.deepEqual(await listCbzImages(archive), ["001.jpg", "002.jpg"]);
    assert.equal((await readComicInfoAndImageCount(archive)).imageCount, 2);
  });

  it("takes a folder's cover from the first real page", async () => {
    const folder = path.join(dataDir, "copied-from-macos");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "001.jpg"), firstPage);
    fs.writeFileSync(path.join(folder, "._001.jpg"), appleDouble);
    const cover = await readCoverImage(folder);
    assert.ok(cover);
    assert.deepEqual(cover.data, firstPage);
  });
});
