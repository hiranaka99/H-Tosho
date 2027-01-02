import { writeCbz } from "./helpers/archives.js";
import { dataDir } from "./helpers/dataDir.js";
import { makeTempDir } from "./helpers/tempDir.js";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, test } from "node:test";
import type { Job } from "../src/jobs/queue.js";
import { watchArchiveIo } from "./helpers/archiveIo.js";

const { initDb } = await import("../src/db/index.js");
const { parseComicInfo } = await import("../src/downloader/comicinfo.js");
const { readComicInfo, setComicInfoFields, setSeriesTitleInCbzFiles } =
  await import("../src/lib/cbz.js");
const { comicInfoSeries } = await import("../src/lib/comicInfoRestore.js");
const { runJob } = await import("../src/jobs/executor.js");
const { kavitaScanTiming } = await import("../src/kavita/libraryOperations.js");
// Poll Kavita's task queue every few milliseconds instead of every 5 s.
Object.assign(kavitaScanTiming, { pollMs: 5, graceMs: 50 });
const { setKavitaConnection, DEFAULT_DOWNLOADER, setDownloaderSettings } =
  await import("../src/services/settings.js");
const { snapshotLibrary } =
  await import("../src/services/galleryDuplicates.js");

initDb();
setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

test("editing ComicInfo.Series updates Kavita and refreshes only the edited archive", async (t) => {
  const file = path.join(dataDir, "Atashi.cbz");
  writeCbz(file, {
    comicInfo:
      "<ComicInfo><Series>Atashi ga Nuite Ageyo kka?</Series><Artist>Sample</Artist><AgeRating>Adults Only 18+</AgeRating></ComicInfo>",
  });
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([{ id: 7, name: "Comics", type: 0 }]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json([{ id: 1, files: [{ filePath: file }] }]);
    if (url.endsWith("/api/Series/42")) {
      return Response.json({
        id: 42,
        libraryId: 7,
        name: "Atashi ga Nuite Ageyo kka?",
        sortName: "Atashi ga Nuite Ageyo kka?",
      });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;

  const job: Job = {
    id: 1,
    type: "edit-comicinfo",
    payload: {
      path: file,
      fields: { Series: "Atashi ga Nuite Ageyokka?" },
      seriesId: 42,
    },
    status: "running",
    progressCurrent: 0,
    progressTotal: 0,
    result: null,
    errorMessage: null,
    createdAt: "",
    startedAt: "",
    finishedAt: null,
    dismissedAt: null,
  };
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: dataDir });
  assert.equal(
    (await snapshotLibrary()).copies[0].title,
    "Atashi ga Nuite Ageyo kka?"
  );
  const listing = t.mock.method(fs.promises, "readdir");
  await runJob(job, () => {});
  assert.equal(
    (await snapshotLibrary()).copies[0].title,
    "Atashi ga Nuite Ageyokka?"
  );
  assert.ok(!listing.mock.calls.some((call) => call.arguments[0] === dataDir));

  const { fields } = parseComicInfo((await readComicInfo(file))!);
  assert.equal(fields.Series, "Atashi ga Nuite Ageyokka?");
  assert.equal(fields.AgeRating, "Adults Only 18+");
  const update = requests.find((request) =>
    request.url.endsWith("/api/Series/update")
  );
  assert.equal(
    JSON.parse(String(update?.init?.body)).name,
    "Atashi ga Nuite Ageyokka?"
  );
  const scan = requests.find((request) =>
    request.url.endsWith("/api/Series/scan")
  );
  assert.deepEqual(JSON.parse(String(scan?.init?.body)), {
    libraryId: 7,
    seriesId: 42,
    forceUpdate: true,
    forceColorscape: false,
  });
});

test("rewrites ComicInfo.Series in every CBZ while preserving chapter metadata", async () => {
  const files = ["Chapter 1.cbz", "Chapter 2.cbz"].map((name, index) => {
    const file = path.join(dataDir, name);
    writeCbz(file, {
      comicInfo: `<ComicInfo><Title>Chapter ${index + 1}</Title><Series>Old Name</Series><Number>${index + 1}</Number></ComicInfo>`,
      pages: [{ name: "001.jpg", data: Buffer.from(`image-${index}`) }],
    });
    return file;
  });

  assert.deepEqual(
    await setSeriesTitleInCbzFiles(files, "Live!: Soto de Koubi Shiyou!"),
    { changed: 2, verified: 2 }
  );
  for (const [index, file] of files.entries()) {
    const fields = parseComicInfo((await readComicInfo(file))!).fields;
    assert.equal(fields.Series, "Live!: Soto de Koubi Shiyou!");
    assert.equal(fields.Title, `Chapter ${index + 1}`);
    assert.equal(fields.Number, String(index + 1));
  }
  assert.deepEqual(
    await setSeriesTitleInCbzFiles(files, "Live!: Soto de Koubi Shiyou!"),
    { changed: 0, verified: 2 }
  );
});

test("a series title rewrite reads up to 8 archives' ComicInfo at a time before writing", async () => {
  const files = Array.from({ length: 12 }, (_, index) =>
    archive(
      `scan-${index}.cbz`,
      `<ComicInfo><Series>Old Name</Series><Number>${index + 1}</Number></ComicInfo>`
    )
  );
  const io = watchArchiveIo();
  try {
    assert.deepEqual(await setSeriesTitleInCbzFiles(files, "New Name"), {
      changed: 12,
      verified: 12,
    });
  } finally {
    io.stop();
  }
  assert.ok(io.seen.peakReads > 1, `peak ${io.seen.peakReads}`);
  assert.ok(io.seen.peakReads <= 8, `peak ${io.seen.peakReads}`);
  for (const [index, file] of files.entries()) {
    assert.equal(
      await readComicInfo(file),
      '<?xml version="1.0" encoding="UTF-8"?>\n' +
        '<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n' +
        "  <Series><![CDATA[New Name]]></Series>\n" +
        `  <Number>${index + 1}</Number>\n` +
        "</ComicInfo>\n"
    );
  }
});

/** A CBZ with one page and, optionally, a ComicInfo.xml entry. */
function archive(name: string, comicInfo?: string): string {
  const file = path.join(dataDir, name);
  writeCbz(file, {
    pages: [
      { name: "001.jpg", data: Buffer.from("image") },
      ...(comicInfo
        ? [{ name: "ComicInfo.xml", data: Buffer.from(comicInfo) }]
        : []),
    ],
  });
  return file;
}

for (const [index, title] of ["Love & Peace", "A <3 B", "A > B"].entries()) {
  test(`writes the series title "${title}" into an archive without ComicInfo.xml`, async () => {
    const file = archive(`bare-${index}.cbz`);

    assert.deepEqual(await setSeriesTitleInCbzFiles([file], title), {
      changed: 1,
      verified: 1,
    });
    const xml = await readComicInfo(file);
    // Both readers agree on what was written: the lenient one and the strict one.
    assert.equal(parseComicInfo(xml!).fields.Series, title);
    assert.equal(comicInfoSeries(xml), title);
    assert.deepEqual(await setSeriesTitleInCbzFiles([file], title), {
      changed: 0,
      verified: 1,
    });
  });
}

test("a series title is written without the characters XML cannot hold", async () => {
  const bare = archive("control-bare.cbz");
  const tagged = archive(
    "control-tagged.cbz",
    "<ComicInfo><Series>Old Name</Series></ComicInfo>"
  );
  const title = "New\u0001 Name\u0008";

  assert.deepEqual(await setSeriesTitleInCbzFiles([bare, tagged], title), {
    changed: 2,
    verified: 2,
  });
  for (const file of [bare, tagged]) {
    const xml = await readComicInfo(file);
    assert.doesNotMatch(xml!, /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/);
    assert.equal(parseComicInfo(xml!).fields.Series, "New Name");
    assert.equal(comicInfoSeries(xml), "New Name");
  }
  assert.deepEqual(await setSeriesTitleInCbzFiles([bare, tagged], title), {
    changed: 0,
    verified: 2,
  });
});

test("leaves an entity-escaped ComicInfo.Series alone when it already holds the title", async () => {
  const original =
    "<ComicInfo><Series>Tom &amp; Jerry</Series><Number>1</Number></ComicInfo>";
  const file = archive("escaped.cbz", original);

  assert.deepEqual(await setSeriesTitleInCbzFiles([file], "Tom & Jerry"), {
    changed: 0,
    verified: 1,
  });
  assert.equal(await readComicInfo(file), original);
});

test("a failed title rewrite removes the ComicInfo.xml it added to an archive that had none", async () => {
  const bare = archive("rollback-bare.cbz");
  const tagged = archive(
    "rollback-tagged.cbz",
    "<ComicInfo><Series>Old Name</Series></ComicInfo>"
  );
  // Readable central directory, unreadable page: the rewrite of this archive
  // fails only after the two before it were already changed.
  const corrupt = archive("rollback-corrupt.cbz");
  const bytes = fs.readFileSync(corrupt);
  bytes.writeUInt32LE(0, 0);
  fs.writeFileSync(corrupt, bytes);

  await assert.rejects(
    setSeriesTitleInCbzFiles([bare, tagged, corrupt], "New Name"),
    /Corrupt ZIP/
  );
  assert.equal(await readComicInfo(bare), null);
  assert.equal(
    await readComicInfo(tagged),
    "<ComicInfo><Series>Old Name</Series></ComicInfo>"
  );
});

test("a raw XML edit renames the Kavita series to the decoded ComicInfo.Series", async () => {
  const file = archive(
    "raw-edit.cbz",
    "<ComicInfo><Series>Tom and Jerry</Series></ComicInfo>"
  );
  const requests: Array<{ url: string; init?: RequestInit }> = [];
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    requests.push({ url, init });
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([{ id: 7, name: "Comics", type: 0 }]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json([{ id: 1, files: [{ filePath: file }] }]);
    if (url.endsWith("/api/Series/42")) {
      return Response.json({
        id: 42,
        libraryId: 7,
        name: "Tom and Jerry",
        sortName: "Tom and Jerry",
      });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;

  const job: Job = {
    id: 2,
    type: "edit-comicinfo",
    payload: {
      path: file,
      // What the editor's XML view sends: XMLSerializer escapes "&" in text.
      xml: "<ComicInfo><Series>Tom &amp; Jerry</Series></ComicInfo>",
      seriesId: 42,
    },
    status: "running",
    progressCurrent: 0,
    progressTotal: 0,
    result: null,
    errorMessage: null,
    createdAt: "",
    startedAt: "",
    finishedAt: null,
    dismissedAt: null,
  };
  await runJob(job, () => {});

  const update = requests.find((request) =>
    request.url.endsWith("/api/Series/update")
  );
  assert.equal(JSON.parse(String(update?.init?.body)).name, "Tom & Jerry");
});

test("an edit of another series' archive in a shared folder changes nothing", async () => {
  const xml = "<ComicInfo><Series>Work B</Series></ComicInfo>";
  const file = archive("Work B.cbz", xml);
  const requests: string[] = [];
  globalThis.fetch = (async (input) => {
    const url = String(input);
    requests.push(url);
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([{ id: 7, name: "Comics", type: 0 }]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json([
        { id: 1, files: [{ filePath: path.join(dataDir, "Work A.cbz") }] },
      ]);
    if (url.endsWith("/api/Series/42"))
      return Response.json({ id: 42, libraryId: 7, name: "Work A" });
    return Response.json({ ok: true });
  }) as typeof fetch;
  const job: Job = {
    id: 3,
    type: "edit-comicinfo",
    payload: { path: file, fields: { Series: "Renamed" }, seriesId: 42 },
    status: "running",
    progressCurrent: 0,
    progressTotal: 0,
    result: null,
    errorMessage: null,
    createdAt: "",
    startedAt: "",
    finishedAt: null,
    dismissedAt: null,
  };
  await assert.rejects(
    runJob(job, () => {}),
    /does not list .*Work B\.cbz under "Work A", so nothing was changed/
  );
  assert.equal(await readComicInfo(file), xml);
  assert.ok(!requests.some((url) => /update|scan/i.test(url)));
});

test("concurrent ComicInfo field edits preserve both changes and every image", async (t) => {
  const dir = makeTempDir("htosho-concurrent-archives-", t);
  const file = path.join(dir, "book.cbz");
  writeCbz(file, {
    comicInfo: "<ComicInfo><Series>Original</Series></ComicInfo>",
  });
  await Promise.all([
    setComicInfoFields(file, { Number: "3" }),
    setComicInfoFields(file, { Title: "Chapter" }),
  ]);
  const fields = parseComicInfo((await readComicInfo(file))!).fields;
  assert.equal(fields.Series, "Original");
  assert.equal(fields.Number, "3");
  assert.equal(fields.Title, "Chapter");
  assert.deepEqual(fs.readdirSync(dir), ["book.cbz"]);
});
