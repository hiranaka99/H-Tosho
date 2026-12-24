import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-bug-hunt-"));
process.env.HTOSHO_DATA_DIR = dataDir;
const { initDb } = await import("../src/db/index.js");
initDb();
const { compileEhentai, compileHitomi, compileNhentai, parseCommonQuery } =
  await import("../src/services/unifiedQuery.js");
const { parseComicInfo, renderComicInfoXml } =
  await import("../src/downloader/comicinfo.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { listCbzImages, readComicInfoAndImageCount, readCoverImage } =
  await import("../src/lib/cbz.js");
const { listOwnSeriesArchives } =
  await import("../src/services/seriesFiles.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings } =
  await import("../src/services/settings.js");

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
      { namespace: null, value: "side story", phrase: true },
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

describe("unified search: a colon inside a title", () => {
  it("searches the title as exact text instead of refusing a filter", () => {
    const query = parsed("Re:Zero");
    assert.deepEqual(query.phrases, ["Re:Zero"]);
    assert.deepEqual(query.keywords, []);
    assert.equal(compileNhentai(query).query, '"Re:Zero"');
    assert.equal(compileEhentai(query).query, '"Re:Zero"');
    // Hitomi reads `re:zero` as a filter and has no exact text search.
    assert.deepEqual(compileHitomi(query).phrases, {
      required: ["Re:Zero"],
      excluded: [],
    });
  });

  it("drops a colon that ends a word", () => {
    const query = parsed("Fate: Stay Night");
    assert.deepEqual(query.keywords, ["Fate", "Stay", "Night"]);
    assert.deepEqual(query.phrases, []);
    assert.equal(compileHitomi(query).query, "Fate Stay Night");
    assert.equal(compileHitomi(query).unsupported, undefined);
  });

  it("keeps a colon inside a number as exact text", () => {
    assert.deepEqual(parsed("Room 12:00").phrases, ["12:00"]);
  });

  it("excludes a title with a colon as exact text", () => {
    const query = parsed("Subaru -Re:Zero");
    assert.deepEqual(query.exclusions, [
      { namespace: null, value: "Re:Zero", phrase: true },
    ]);
    assert.equal(compileNhentai(query).query, '-"Re:Zero" Subaru');
    assert.equal(compileEhentai(query).query, '-"Re:Zero" Subaru');
    assert.deepEqual(compileHitomi(query).phrases, {
      required: [],
      excluded: ["Re:Zero"],
    });
  });

  it("still refuses a filter that belongs to one Doujin Provider", () => {
    for (const raw of [
      "mixed:glasses",
      "other:glasses",
      "f:glasses",
      "pages:>20",
      "type:manga",
      'unknown:"two words"',
    ])
      assert.match(parseCommonQuery(raw).error ?? "", /not available/, raw);
  });

  it("still reads the shared filters", () => {
    assert.deepEqual(parsed("artist:mana Re:Zero").filters, [
      { namespace: "artist", value: "mana" },
    ]);
  });
});

describe("a ComicInfo.xml with a commented-out element", () => {
  const xml = [
    '<?xml version="1.0" encoding="utf-8"?>',
    "<ComicInfo>",
    "  <Series>Real series</Series>",
    "  <!-- <Series>Old series</Series> <Number>9</Number> -->",
    "  <Title>Chapter 1</Title>",
    "  <Notes><![CDATA[kept <!-- as written -->]]></Notes>",
    "</ComicInfo>",
  ].join("\n");

  it("reads the real elements, not the comment", () => {
    const doc = parseComicInfo(xml);
    assert.deepEqual(doc.order, ["Series", "Title", "Notes"]);
    assert.equal(doc.fields.Series, "Real series");
    assert.equal(doc.fields.Number, undefined);
    assert.equal(doc.fields.Notes, "kept <!-- as written -->");
  });

  it("keeps the real elements when another field is rewritten", () => {
    const doc = parseComicInfo(xml);
    const rewritten = parseComicInfo(
      renderComicInfoXml({
        values: { ...doc.fields, Title: "Chapter 2" },
        order: doc.order,
        rawInner: doc.rawInner,
        edited: ["Title"],
      })
    );
    assert.deepEqual(rewritten.fields, {
      Series: "Real series",
      Title: "Chapter 2",
      Notes: "kept <!-- as written -->",
    });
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

describe("a series in a library's second folder", () => {
  const first = path.join(dataDir, "library", "first");
  const second = path.join(dataDir, "library", "second");
  const seriesDir = path.join(second, "Shared title");
  fs.mkdirSync(first, { recursive: true });
  fs.mkdirSync(seriesDir, { recursive: true });
  fs.writeFileSync(path.join(seriesDir, "Chapter 1.cbz"), buildZip([]));
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: "" });
  /** The Kavita libraries the caller already holds. */
  const libraries = [
    {
      id: 7,
      name: "Manga",
      monitor: true,
      mediaFormat: "manga" as const,
      path: first,
      paths: [first, second],
    },
  ];
  const series = { id: 1, libraryId: 7, folderPath: seriesDir };
  const list = () =>
    listOwnSeriesArchives(
      {
        getChaptersBySeries: async () => [
          {
            id: 1,
            files: [{ filePath: path.join(seriesDir, "Chapter 1.cbz") }],
          },
        ],
      },
      libraries,
      series,
      "root"
    );

  it("is found where Kavita says it is", async () => {
    const { dir, files } = await list();
    assert.equal(dir, seriesDir);
    assert.deepEqual(files, [path.join(seriesDir, "Chapter 1.cbz")]);
  });

  it("is not confused with a same-named series in the first folder", async () => {
    const namesake = path.join(first, "Shared title");
    fs.mkdirSync(namesake);
    fs.writeFileSync(path.join(namesake, "Other series.cbz"), buildZip([]));
    const { dir, files } = await list();
    assert.equal(dir, seriesDir);
    assert.deepEqual(files, [path.join(seriesDir, "Chapter 1.cbz")]);
  });
});
