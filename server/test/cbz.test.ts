import { pathContains } from "../src/lib/paths.js";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs, { writeFileSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import { describe, it } from "node:test";

import {
  listCbzImages,
  readCoverImage,
  readComicInfo,
  readComicInfoAndImageCount,
  readZipEntryFromDisk,
  rewriteZipEntry,
  mergeCbzFiles,
} from "../src/lib/cbz.js";
import { buildZipFromFiles } from "../src/downloader/zip.js";
import { buildZip, zipEntries } from "./helpers/zip.js";
import { makeTempDir } from "./helpers/tempDir.js";
import {
  parseComicInfo,
  renderComicInfoXml,
} from "../src/downloader/comicinfo.js";

const dir = makeTempDir("htosho-cbz-");
const cbzPath = path.join(dir, "sample.cbz");

/** A few realistic-looking entries: compressible text, incompressible bytes, and the metadata file. */
function makeSampleArchive(): { entries: Record<string, Buffer> } {
  const pages = Array.from({ length: 5 }, (_, i) =>
    Buffer.alloc(64 * 1024, (i * 37 + 1) & 0xff)
  ); // stored (incompressible)
  const comicInfo = Buffer.from(
    '<?xml version="1.0" encoding="UTF-8"?>\n<ComicInfo>\n  <Title><![CDATA[Sample Gallery]]></Title>\n</ComicInfo>\n',
    "utf8"
  ); // deflated (compressible)
  const entries: Record<string, Buffer> = {
    "001.jpg": pages[0],
    "002.jpg": pages[1],
    "003.jpg": pages[2],
    "004.jpg": pages[3],
    "005.jpg": pages[4],
    "ComicInfo.xml": comicInfo,
  };
  writeFileSync(
    cbzPath,
    buildZip(Object.entries(entries).map(([name, data]) => ({ name, data })))
  );
  return { entries };
}

describe("pathContains", () => {
  it("accepts descendants but rejects sibling paths with a shared prefix", () => {
    assert.equal(
      pathContains("/media/manga", "/media/manga/title/book.cbz"),
      true
    );
    assert.equal(
      pathContains("/media/manga", "/media/manga-archive/title/book.cbz"),
      false
    );
    assert.equal(pathContains("C:\\Manga", "C:\\Manga\\Title\\book.cbz"), true);
  });
});

describe("file-based archive replacement", () => {
  it("preserves the previous archive on packing failure and replaces it on success", async () => {
    const fixture = makeTempDir("htosho-zip-replace-");
    try {
      const destination = path.join(fixture, "existing.cbz");
      const previous = buildZip([
        { name: "001.jpg", data: Buffer.from("old image") },
      ]);
      writeFileSync(destination, previous);
      await assert.rejects(
        buildZipFromFiles(
          [{ name: "001.jpg", path: path.join(fixture, "missing") }],
          destination
        ),
        { code: "ENOENT" }
      );
      assert.deepEqual(readFileSync(destination), previous);
      const page = path.join(fixture, "page");
      writeFileSync(page, "replacement image");
      await buildZipFromFiles([{ name: "001.jpg", path: page }], destination);
      assert.equal(
        (await readZipEntryFromDisk(destination, "001.jpg")).toString(),
        "replacement image"
      );
      assert.deepEqual(readdirSync(fixture).toSorted(), [
        "existing.cbz",
        "page",
      ]);
    } finally {
      fs.rmSync(fixture, { recursive: true, force: true });
    }
  });
});

/**
 * Hand-crafted archive emulating a foreign tool: stored entry with a non-empty
 * extra field in BOTH the local header and the central directory record. Our
 * own writer never emits extra fields, so this exercises the reader's offset
 * math against headers it did not produce.
 */
function makeForeignArchive(p: string): void {
  const name = Buffer.from("a.txt", "utf8");
  const data = Buffer.from("foreign content", "utf8");
  const extra = Buffer.from([0x00, 0x01, 0xaa, 0xbb]);
  const crc = crc32(data) >>> 0;

  const local = Buffer.alloc(30 + name.length + extra.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6); // no flags
  local.writeUInt16LE(0, 8); // stored
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(data.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(extra.length, 28);
  name.copy(local, 30);
  extra.copy(local, 30 + name.length);

  const central = Buffer.alloc(46 + name.length + extra.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(data.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(extra.length, 30);
  central.writeUInt32LE(0, 42); // local offset
  name.copy(central, 46);
  extra.copy(central, 46 + name.length);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(local.length + data.length, 16);

  writeFileSync(p, Buffer.concat([local, data, central, eocd]));
}

describe("cbz zip reader", () => {
  it("reads entries and contents from our own writer", async () => {
    const { entries } = makeSampleArchive();
    const list = await zipEntries(cbzPath);
    assert.deepEqual(
      list.map((e) => e.name),
      ["001.jpg", "002.jpg", "003.jpg", "004.jpg", "005.jpg", "ComicInfo.xml"]
    );
    for (const [name, data] of Object.entries(entries)) {
      assert.ok(
        (await readZipEntryFromDisk(cbzPath, name)).equals(data),
        `entry ${name} round-trips`
      );
    }
    await assert.rejects(
      readZipEntryFromDisk(cbzPath, "missing.jpg"),
      /not found/
    );
  });

  it("reads archives with local-header extra fields (foreign tools)", async () => {
    const foreign = path.join(dir, "foreign.cbz");
    makeForeignArchive(foreign);
    const list = await zipEntries(foreign);
    assert.equal(list.length, 1);
    assert.equal(list[0].name, "a.txt");
    assert.equal(
      (await readZipEntryFromDisk(foreign, "a.txt")).toString("utf8"),
      "foreign content"
    );
  });

  it("rejects non-zip input", async () => {
    const file = path.join(dir, "not-a-zip.cbz");
    writeFileSync(file, "definitely not a zip file");
    await assert.rejects(readZipEntryFromDisk(file, "001.jpg"), /Not a ZIP/);
  });
});

describe("cbz rewrite", () => {
  it("rewrites maximum-length ASCII and Unicode archive names without extending them", async () => {
    const fixture = makeTempDir("htosho-long-cbz-");
    const names = ["a".repeat(251) + ".cbz", "界".repeat(83) + "aa.cbz"];
    const image = Buffer.from("image data must survive");
    const metadata = Buffer.from(
      "<ComicInfo><Series>Updated</Series></ComicInfo>"
    );
    for (const name of names) {
      assert.equal(Buffer.byteLength(name), 255);
      writeFileSync(
        path.join(fixture, name),
        buildZip([{ name: "001.jpg", data: image }])
      );
    }
    await Promise.all(
      names.map((name) =>
        rewriteZipEntry(path.join(fixture, name), "ComicInfo.xml", metadata)
      )
    );
    for (const name of names) {
      const archive = path.join(fixture, name);
      assert.deepEqual(await readZipEntryFromDisk(archive, "001.jpg"), image);
      assert.deepEqual(
        await readZipEntryFromDisk(archive, "ComicInfo.xml"),
        metadata
      );
    }
    assert.deepEqual(
      readdirSync(fixture).toSorted(),
      names.toSorted(),
      "only the original archive names remain"
    );
  });

  it("preserves a long-named source and removes staging files when rewriting fails", async () => {
    const fixture = makeTempDir("htosho-long-fail-");
    const name = "b".repeat(251) + ".cbz",
      file = path.join(fixture, name);
    writeFileSync(file, "invalid archive");
    await assert.rejects(
      rewriteZipEntry(file, "ComicInfo.xml", Buffer.from("<ComicInfo/>")),
      /Not a ZIP/
    );
    assert.equal(readFileSync(file, "utf8"), "invalid archive");
    assert.deepEqual(readdirSync(fixture), [name]);
  });

  it("replaces an entry, preserving all others byte-for-byte", async () => {
    const { entries } = makeSampleArchive();
    const before = await zipEntries(cbzPath);
    const newXml = Buffer.from(
      "<ComicInfo><Title>New</Title></ComicInfo>",
      "utf8"
    );

    await rewriteZipEntry(cbzPath, "ComicInfo.xml", newXml);

    const after = await zipEntries(cbzPath);
    assert.equal(after.length, before.length);
    for (const name of Object.keys(entries)) {
      if (name === "ComicInfo.xml") continue;
      const b = before.find((e) => e.name === name)!;
      const a = after.find((e) => e.name === name)!;
      // Same position and payload — nothing was reordered or re-compressed.
      assert.equal(a.localOffset, b.localOffset, `${name} offset unchanged`);
      assert.ok(
        (await readZipEntryFromDisk(cbzPath, name)).equals(entries[name]),
        `${name} content intact`
      );
    }
    assert.equal(await readComicInfo(cbzPath), newXml.toString("utf8"));
  });
});

describe("comicinfo parse/render", () => {
  const sample = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema">',
    '  <Title><![CDATA[Sample & "Quoted" <Gallery>]]></Title>',
    "  <Series>Sample Series</Series>",
    '  <Pages><Page Image="001.jpg"/></Pages>',
    "  <Web/>",
    "</ComicInfo>",
  ].join("\n");

  it("decodes CDATA, plain, self-closing and nested tags in document order", () => {
    const doc = parseComicInfo(sample);
    assert.deepEqual(doc.order, ["Title", "Series", "Pages", "Web"]);
    assert.equal(doc.fields.Title, 'Sample & "Quoted" <Gallery>');
    assert.equal(doc.fields.Series, "Sample Series");
    assert.equal(doc.fields.Web, "");
    assert.ok(
      doc.rawInner.Pages.includes('<Page Image="001.jpg"/>'),
      "nested content kept raw"
    );
  });

  it("round-trips untouched documents and applies edits with CDATA", () => {
    const doc = parseComicInfo(sample);
    // No edits: nested <Pages> must survive verbatim.
    const untouched = renderComicInfoXml({
      values: doc.fields,
      order: doc.order,
      rawInner: doc.rawInner,
    });
    assert.ok(untouched.includes('<Page Image="001.jpg"/>'));

    // Edit one known field + add a new one; unknown tags stay intact.
    const edited = ["Title"];
    const out = renderComicInfoXml({
      values: { ...doc.fields, Title: "New <Title>", Year: "2026" },
      order: doc.order,
      rawInner: doc.rawInner,
      edited,
    });
    const reparsed = parseComicInfo(out);
    assert.equal(reparsed.fields.Title, "New <Title>");
    assert.ok(
      out.includes("<![CDATA[New <Title>]]>"),
      "edited value is CDATA-wrapped"
    );
    assert.equal(reparsed.fields.Year, "2026");
    assert.ok(
      out.includes('<Page Image="001.jpg"/>'),
      "unknown nested tag preserved"
    );
    assert.ok(
      reparsed.order.indexOf("Pages") < reparsed.order.indexOf("Year"),
      "new tags append after original order"
    );
  });

  it("handles an XML declaration before a bare <ComicInfo> root (no attributes)", () => {
    // Real-world shape: HakuNetsu-style files with a prefix declaration and a
    // bare root tag — the body slice must start after the root's own index.
    const doc = parseComicInfo(
      [
        "<?xml version='1.0' encoding='utf-8'?>",
        "<ComicInfo>",
        "  <Manga>Yes</Manga>",
        "  <Series>Some Series</Series>",
        '  <Pages><Page Image="0" Type="FrontCover" /></Pages>',
        "  <Tags>a,b,c</Tags>",
        "</ComicInfo>",
      ].join("\n")
    );
    assert.deepEqual(doc.order, ["Manga", "Series", "Pages", "Tags"]);
    assert.equal(doc.fields.Manga, "Yes");
    assert.equal(doc.fields.Series, "Some Series");
    assert.equal(doc.fields.Tags, "a,b,c");
    assert.ok(
      doc.rawInner.Pages.includes('<Page Image="0" Type="FrontCover" />')
    );
  });

  it("omits empty values", () => {
    const out = renderComicInfoXml({
      values: { Title: "", Series: "Kept" },
      edited: ["Title", "Series"],
    });
    assert.ok(!out.includes("<Title>"));
    assert.ok(out.includes("<Series><![CDATA[Kept]]></Series>"));
  });

  it("parses documents without a ComicInfo root as empty", () => {
    const doc = parseComicInfo("<not-comicinfo/>");
    assert.deepEqual(doc.order, []);
  });
});

// ---------------- mergeCbzFiles ----------------

/** Build a minimal .cbz at p; include ComicInfo.xml only when xml is given. */
function makeCbz(p: string, comicInfoXml?: string): void {
  const entries = [
    { name: "001.jpg", data: Buffer.alloc(8 * 1024, 7) },
    ...(comicInfoXml
      ? [{ name: "ComicInfo.xml", data: Buffer.from(comicInfoXml, "utf8") }]
      : []),
  ];
  writeFileSync(p, buildZip(entries));
}

describe("mergeCbzFiles", () => {
  const base = makeTempDir("htosho-merge-");
  const srcDir = path.join(base, "sources");

  it("moves files into one folder and stamps chapter numbers, preserving other fields", async () => {
    fs.mkdirSync(srcDir, { recursive: true });
    const ch1 = path.join(srcDir, "ch1.cbz");
    const ch2 = path.join(srcDir, "ch2.cbz");
    makeCbz(
      ch1,
      '<?xml version="1.0" encoding="UTF-8"?>\n<ComicInfo>\n  <Title>Chapter One</Title>\n  <Number>1</Number>\n</ComicInfo>\n'
    );
    makeCbz(ch2); // no metadata at all
    const target = path.join(base, "Merged Series");

    const r = await mergeCbzFiles([ch1, ch2], target, {
      [ch1]: "7",
      [ch2]: "8",
    });

    assert.equal(r.failed.length, 0);
    assert.deepEqual(
      r.moved.toSorted(),
      [path.join(target, "ch1.cbz"), path.join(target, "ch2.cbz")].toSorted()
    );
    assert.equal(r.chaptered.length, 2);
    // Sources are gone — this is a move, not a copy.
    assert.ok(!fs.existsSync(ch1) && !fs.existsSync(ch2));
    const f1 = parseComicInfo(
      (await readComicInfo(path.join(target, "ch1.cbz")))!
    ).fields;
    assert.equal(f1.Number, "7");
    assert.equal(f1.Title, "Chapter One"); // untouched fields survive
    const f2 = parseComicInfo(
      (await readComicInfo(path.join(target, "ch2.cbz")))!
    ).fields;
    assert.equal(f2.Number, "8");
  });

  it("resolves name collisions with a numeric suffix", async () => {
    fs.mkdirSync(srcDir, { recursive: true });
    const incoming = path.join(srcDir, "dup.cbz");
    makeCbz(incoming, "<ComicInfo><Title>Incoming</Title></ComicInfo>");
    const target = path.join(base, "Collision");
    fs.mkdirSync(target);
    makeCbz(
      path.join(target, "dup.cbz"),
      "<ComicInfo><Title>Existing</Title></ComicInfo>"
    );

    const r = await mergeCbzFiles([incoming], target);

    assert.equal(r.failed.length, 0);
    assert.equal(r.moved[0], path.join(target, "dup (2).cbz"));
    assert.ok(fs.existsSync(path.join(target, "dup.cbz")));
    assert.equal(
      (await readComicInfo(path.join(target, "dup.cbz")))?.includes("Existing"),
      true
    );
  });

  it("shortens a clashing name so its numeric suffix still fits 255 bytes", async () => {
    // 85 three-byte characters: the .cbz name uses all 255 bytes.
    const name = `${"あ".repeat(83)}a.cbz`;
    fs.mkdirSync(srcDir, { recursive: true });
    const incoming = path.join(srcDir, name);
    makeCbz(incoming);
    const target = path.join(base, "FullLengthCollision");
    fs.mkdirSync(target);
    makeCbz(path.join(target, name));

    const r = await mergeCbzFiles([incoming], target);

    assert.equal(r.failed.length, 0);
    const moved = path.basename(r.moved[0]);
    assert.ok(Buffer.byteLength(moved, "utf8") <= 255, moved);
    assert.equal(moved, `${"あ".repeat(82)} (2).cbz`);
  });

  it("keeps files already in the target folder in place and still stamps them", async () => {
    const target = path.join(base, "InPlace");
    fs.mkdirSync(target);
    const here = path.join(target, "here.cbz");
    makeCbz(here);

    const r = await mergeCbzFiles([here], target, { [here]: "3" });

    assert.equal(r.failed.length, 0);
    assert.equal(r.moved[0], here);
    assert.equal(
      parseComicInfo((await readComicInfo(here))!).fields.Number,
      "3"
    );
  });

  it("reports missing and non-cbz sources as failures instead of throwing", async () => {
    fs.mkdirSync(srcDir, { recursive: true });
    const note = path.join(srcDir, "notes.txt");
    writeFileSync(note, "not an archive");
    const target = path.join(base, "Failures");

    const r = await mergeCbzFiles(
      [path.join(srcDir, "missing.cbz"), note],
      target
    );

    assert.equal(r.moved.length, 0);
    assert.equal(r.failed.length, 2);
    assert.match(r.failed[0].error, /not found/);
    assert.match(r.failed[1].error, /not a \.cbz/);
  });

  it("rejects a relative target directory", async () => {
    await assert.rejects(() => mergeCbzFiles([], "relative/dir"), /absolute/);
  });

  it("removes source folders left empty by the move but keeps folders with other content", async () => {
    const vol1 = path.join(base, "Series A", "vol1");
    const vol2 = path.join(base, "Series B", "vol2");
    fs.mkdirSync(vol1, { recursive: true });
    fs.mkdirSync(vol2, { recursive: true });
    makeCbz(path.join(vol1, "a.cbz"));
    makeCbz(path.join(vol2, "b.cbz"));
    writeFileSync(path.join(vol2, "keep.txt"), "stay"); // vol2 must survive
    const target = path.join(base, "Merged Cleanup");

    const r = await mergeCbzFiles(
      [path.join(vol1, "a.cbz"), path.join(vol2, "b.cbz")],
      target
    );

    assert.equal(r.failed.length, 0);
    assert.equal(r.moved.length, 2);
    assert.ok(!fs.existsSync(vol1), "emptied source folder should be removed");
    assert.ok(
      fs.existsSync(path.join(vol2, "keep.txt")),
      "non-empty source folder must survive"
    );
    assert.ok(fs.existsSync(target));
  });

  it("stamps the merged series name into ComicInfo.Series so Kavita keeps one series", async () => {
    const vol1 = path.join(base, "Series C", "vol1");
    const vol2 = path.join(base, "Series C", "vol2");
    fs.mkdirSync(vol1, { recursive: true });
    fs.mkdirSync(vol2, { recursive: true });
    makeCbz(
      path.join(vol1, "a.cbz"),
      "<ComicInfo><Series>Old Name A</Series></ComicInfo>"
    );
    makeCbz(path.join(vol2, "b.cbz")); // no metadata at all
    const target = path.join(base, "Merged Series C");

    const r = await mergeCbzFiles(
      [path.join(vol1, "a.cbz"), path.join(vol2, "b.cbz")],
      target,
      {},
      "Merged Series C"
    );

    assert.equal(r.failed.length, 0);
    assert.equal(r.moved.length, 2);
    const f1 = parseComicInfo(
      (await readComicInfo(path.join(target, "a.cbz")))!
    ).fields;
    assert.equal(f1.Series, "Merged Series C");
    const f2 = parseComicInfo(
      (await readComicInfo(path.join(target, "b.cbz")))!
    ).fields;
    assert.equal(f2.Series, "Merged Series C");
  });
});

/**
 * Single-entry archive with a DEFLATED image payload — our own writer stores
 * images (method 0), so this emulates a foreign tool that compresses them.
 */
function makeDeflatedImageArchive(p: string, data: Buffer): void {
  const name = Buffer.from("001.jpg", "utf8");
  const compressed = deflateRawSync(data);
  const crc = crc32(data) >>> 0;

  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4);
  local.writeUInt16LE(0, 6); // no flags
  local.writeUInt16LE(8, 8); // deflated
  local.writeUInt32LE(crc, 14);
  local.writeUInt32LE(compressed.length, 18);
  local.writeUInt32LE(data.length, 22);
  local.writeUInt16LE(name.length, 26);
  local.writeUInt16LE(0, 28);
  name.copy(local, 30);

  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0);
  central.writeUInt16LE(20, 4);
  central.writeUInt16LE(20, 6);
  central.writeUInt16LE(0, 8);
  central.writeUInt16LE(8, 10); // deflated
  central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(compressed.length, 20);
  central.writeUInt32LE(data.length, 24);
  central.writeUInt16LE(name.length, 28);
  central.writeUInt16LE(0, 30);
  central.writeUInt32LE(0, 42); // local offset
  name.copy(central, 46);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(1, 8);
  eocd.writeUInt16LE(1, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(local.length + compressed.length, 16);

  writeFileSync(p, Buffer.concat([local, compressed, central, eocd]));
}

describe("readCoverImage", () => {
  it("returns the first image entry of a cbz in archive order", async () => {
    const { entries } = makeSampleArchive();
    const img = await readCoverImage(cbzPath);
    assert.ok(img);
    assert.equal(img.mime, "image/jpeg");
    assert.ok(img.data.equals(entries["001.jpg"]));
  });

  it("reuses the image list's ZIP directory across repeated cover reads", async (t) => {
    const archive = path.join(dir, "cached-cover.cbz");
    const data = Buffer.alloc(8192, 1);
    writeFileSync(
      archive,
      buildZip([
        { name: "01.png", data },
        { name: "02.jpg", data: randomBytes(16384) },
      ])
    );
    assert.deepEqual(await listCbzImages(archive), ["01.png", "02.jpg"]);

    const { open } = fs.promises;
    const readPositions: number[] = [];
    t.mock.method(
      fs.promises,
      "open",
      async (...args: Parameters<typeof open>) => {
        const handle = await open(...args);
        if (args[0] === archive) {
          const { read } = handle;
          t.mock.method(
            handle,
            "read",
            (
              buffer: Buffer,
              offset: number,
              length: number,
              position: number
            ) => {
              readPositions.push(position);
              return read.call(handle, { buffer, offset, length, position });
            }
          );
        }
        return handle;
      }
    );

    assert.deepEqual(await readCoverImage(archive), {
      data,
      mime: "image/png",
    });
    assert.deepEqual(await readCoverImage(archive), {
      data,
      mime: "image/png",
    });
    assert.ok(readPositions.length > 0);
    assert.ok(readPositions.every((position) => position < data.length));
  });

  it("refreshes the cover after an archive is replaced with the same size and mtime", async () => {
    const archive = path.join(dir, "replace-cover.cbz");
    const replacement = path.join(dir, "replacement-cover.cbz");
    const mtime = new Date("2026-01-01T12:00:00Z");
    const oldImage = Buffer.from("old cover");
    const newImage = Buffer.from("new cover");
    writeFileSync(archive, buildZip([{ name: "01.jpg", data: oldImage }]));
    writeFileSync(replacement, buildZip([{ name: "01.png", data: newImage }]));
    fs.utimesSync(archive, mtime, mtime);
    fs.utimesSync(replacement, mtime, mtime);
    const before = fs.statSync(archive);
    assert.deepEqual(await readCoverImage(archive), {
      data: oldImage,
      mime: "image/jpeg",
    });

    fs.renameSync(replacement, archive);
    const after = fs.statSync(archive);
    assert.equal(after.size, before.size);
    assert.equal(after.mtimeMs, before.mtimeMs);
    assert.deepEqual(await readCoverImage(archive), {
      data: newImage,
      mime: "image/png",
    });
  });

  it("recognizes modern image formats like AVIF (Hitomi galleries)", async () => {
    const p = path.join(dir, "avif.cbz");
    const page = Buffer.alloc(16 * 1024, 3);
    writeFileSync(
      p,
      buildZip([
        { name: "ComicInfo.xml", data: Buffer.from("<ComicInfo/>") },
        { name: "01.avif", data: page },
        { name: "02.avif", data: Buffer.alloc(16 * 1024, 4) },
      ])
    );
    const img = await readCoverImage(p);
    assert.ok(img);
    assert.equal(img.mime, "image/avif");
    assert.ok(img.data.equals(page));
  });

  it("inflates deflated image entries written by foreign tools", async () => {
    const p = path.join(dir, "deflated.cbz");
    const data = Buffer.alloc(32 * 1024, 7);
    makeDeflatedImageArchive(p, data);
    const img = await readCoverImage(p);
    assert.ok(img);
    assert.equal(img.mime, "image/jpeg");
    assert.ok(img.data.equals(data));
  });

  it("returns null for archives without image entries", async () => {
    const p = path.join(dir, "text-only.cbz");
    writeFileSync(
      p,
      buildZip([
        { name: "ComicInfo.xml", data: Buffer.from("<ComicInfo/>") },
        { name: "notes.txt", data: Buffer.from("hi") },
      ])
    );
    assert.equal(await readCoverImage(p), null);
  });

  it("returns the first image of a folder in name order, skipping non-images", async () => {
    const f = path.join(dir, "folder-out");
    fs.mkdirSync(f, { recursive: true });
    writeFileSync(path.join(f, "001.jpg"), Buffer.from("jpg-bytes"));
    writeFileSync(path.join(f, "002.png"), Buffer.from("png-bytes"));
    writeFileSync(path.join(f, "ComicInfo.xml"), Buffer.from("<ComicInfo/>"));
    const img = await readCoverImage(f);
    assert.ok(img);
    assert.equal(img.mime, "image/jpeg");
    assert.deepEqual(img.data, Buffer.from("jpg-bytes"));
  });

  it("returns null for missing paths and image-less folders", async () => {
    assert.equal(await readCoverImage(path.join(dir, "nope.cbz")), null);
    const f = path.join(dir, "empty-folder");
    fs.mkdirSync(f, { recursive: true });
    writeFileSync(path.join(f, "ComicInfo.xml"), Buffer.from("<ComicInfo/>"));
    assert.equal(await readCoverImage(f), null);
  });
});

describe("archives packed on macOS", () => {
  const firstPage = Buffer.from("FIRST-PAGE-IMAGE");
  const appleDouble = Buffer.from("\x00\x05\x16\x07AppleDouble resource fork");
  const archive = path.join(dir, "packed-on-macos.cbz");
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
    const folder = path.join(dir, "copied-from-macos");
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, "001.jpg"), firstPage);
    fs.writeFileSync(path.join(folder, "._001.jpg"), appleDouble);
    const cover = await readCoverImage(folder);
    assert.ok(cover);
    assert.deepEqual(cover.data, firstPage);
  });
});

describe("CBZ zip safety and abort", () => {
  it("cover reads cap inflate output instead of trusting the declared size", async (t) => {
    const workDir = makeTempDir("htosho-cbz-bomb-", t);
    const bomb = path.join(workDir, "bomb.cbz");
    const zip = buildZip([
      { name: "01.png", data: Buffer.alloc(33 * 1024 * 1024) },
    ]);
    // Lie in the central directory: claim the 33 MiB page is 100 bytes.
    const eocd = zip.length - 22;
    const central = zip.readUInt32LE(eocd + 16);
    zip.writeUInt32LE(100, central + 24);
    fs.writeFileSync(bomb, zip);
    assert.equal(await readCoverImage(bomb), null);
    await assert.rejects(
      readZipEntryFromDisk(bomb, "01.png", 1024 * 1024),
      /limit|exceeds|buffer/i
    );

    const truncated = path.join(workDir, "truncated.cbz");
    const small = buildZip([
      { name: "01.png", data: Buffer.from("not really an image but fine") },
    ]);
    const cd = small.readUInt32LE(small.length - 22 + 16);
    small.writeUInt32LE(0x7fffffff, cd + 20); // compressed size far past EOF
    fs.writeFileSync(truncated, small);
    await assert.rejects(
      readZipEntryFromDisk(truncated, "01.png"),
      /exceeds|past end/
    );
  });

  it("buildZipFromFiles aborts cleanly when signal is aborted", async (t) => {
    const workDir = makeTempDir("htosho-zip-abort-", t);
    const img = path.join(workDir, "001.jpg");
    const dest = path.join(workDir, "out.cbz");
    fs.writeFileSync(img, Buffer.from("image-data"));

    const controller = new AbortController();
    controller.abort(new Error("Cancelled by user"));
    await assert.rejects(
      buildZipFromFiles(
        [{ name: "001.jpg", path: img }],
        dest,
        [],
        controller.signal
      ),
      /Cancelled by user/
    );
    assert.equal(fs.existsSync(dest), false);
  });
});
