import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

const dataDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-library-path-mapping-")
);
process.env.HTOSHO_DATA_DIR = dataDir;
const { initDb } = await import("../src/db/index.js");
initDb();
const { createPathTranslator } = await import("../src/kavita/libraryPaths.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings } =
  await import("../src/services/settings.js");

/** A host folder under this test's data directory. */
const host = (...segments: string[]) => path.join(dataDir, ...segments);

describe("Kavita→host translation", () => {
  it("puts a Kavita path under its mapped host folder", () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "/kavita/Manga", localPath: host("manga") },
    ]);
    assert.equal(
      paths.toHost("/kavita/Manga/Author/Series"),
      host("manga", "Author", "Series")
    );
  });

  it("uses the most specific Kavita root among overlapping mappings", () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "/kavita", localPath: host("everything") },
      { kavitaPath: "/kavita/Manga/", localPath: host("manga") },
    ]);
    assert.equal(paths.toHost("/kavita/Manga/Series"), host("manga", "Series"));
    assert.equal(
      paths.toHost("/kavita/Doujins/Series"),
      host("everything", "Doujins", "Series")
    );
  });

  it("matches Windows drive roots in any letter case, keeping the reported subpath", () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "Z:\\Manga", localPath: host("manga") },
      { kavitaPath: "Y:\\", localPath: host("drive") },
    ]);
    assert.equal(
      paths.toHost("z:/MANGA/Author/Series"),
      host("manga", "Author", "Series")
    );
    assert.equal(paths.toHost("y:\\Series"), host("drive", "Series"));
  });

  it("matches UNC roots in any letter case", () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "\\\\nas\\Share", localPath: host("share") },
    ]);
    assert.equal(paths.toHost("//NAS/share/Series"), host("share", "Series"));
  });

  it("reads a root starting with `//` as UNC only when it names a server and a share", () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "//data", localPath: host("data") },
    ]);
    assert.equal(paths.toHostOrNull("//DATA/Series"), null);
    assert.equal(paths.toHost("//data/Series"), host("data", "Series"));
  });

  it("matches POSIX roots only in their own letter case", () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "/kavita/Manga", localPath: host("manga") },
    ]);
    assert.equal(paths.toHostOrNull("/kavita/manga/Series"), null);
    assert.equal(paths.toHost("/kavita/manga/Series"), "/kavita/manga/Series");
  });

  it("refuses a path with a `..` or `.` segment under a mapped root", () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "/kavita/Manga", localPath: host("manga") },
    ]);
    for (const traversal of [
      "/kavita/Manga/../Secret",
      "/kavita/Manga/Series/../../Secret",
      "/kavita/Manga/./Series",
      "/kavita/Manga\\..\\Secret",
    ])
      assert.equal(paths.toHostOrNull(traversal), null, traversal);
  });

  it(
    "refuses a translation that would land outside the mapped host folder",
    {
      skip:
        process.platform !== "win32" && "drive segments only escape on Windows",
    },
    () => {
      const paths = createPathTranslator(() => [
        { kavitaPath: "/kavita/Manga", localPath: host("manga") },
      ]);
      assert.equal(paths.toHostOrNull("/kavita/Manga/Q:/Series"), null);
    }
  );

  it("gives null from toHostOrNull and Kavita's own path from toHost when no mapping applies", () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "/kavita/Manga", localPath: host("manga") },
    ]);
    for (const unmapped of ["/kavita/Doujins/Series", "/kavita/MangaPlus"]) {
      assert.equal(paths.toHostOrNull(unmapped), null);
      assert.equal(paths.toHost(unmapped), unmapped);
    }
    assert.equal(createPathTranslator(() => undefined).toHost("/a/b"), "/a/b");
  });
});

describe("host→Kavita translation", () => {
  const manga = host("inverse", "manga");
  fs.mkdirSync(path.join(manga, "Series"), { recursive: true });

  it("puts a host path under its mapping's Kavita root, or keeps it when unmapped", async () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "/kavita/Manga/", localPath: manga },
    ]);
    assert.equal(
      await paths.toKavita(path.join(manga, "Series")),
      "/kavita/Manga/Series"
    );
    const elsewhere = host("inverse", "elsewhere");
    assert.equal(await paths.toKavita(elsewhere), elsewhere);
  });

  it("gives the Kavita root with no trailing separator for the mapped host folder itself", async () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "/kavita/Manga/", localPath: manga },
    ]);
    assert.equal(await paths.toKavita(manga), "/kavita/Manga");
    for (const [kavitaPath, expected] of [
      ["/", "/"],
      ["Z:\\", "Z:/"],
    ])
      assert.equal(
        await createPathTranslator(() => [
          { kavitaPath, localPath: manga },
        ]).toKavita(manga),
        expected
      );
  });

  it("answers with the first mapping in list order when two share a host folder", async () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "/kavita/A", localPath: manga },
      { kavitaPath: "/kavita/B", localPath: manga },
    ]);
    assert.equal(
      await paths.toKavita(path.join(manga, "Series")),
      "/kavita/A/Series"
    );
    assert.equal(paths.toHost("/kavita/B/Series"), path.join(manga, "Series"));
  });

  it("resolves symlinks on both sides", async () => {
    const link = host("inverse", "manga-link");
    fs.symlinkSync(manga, link, "junction");
    const throughLink = createPathTranslator(() => [
      { kavitaPath: "/kavita/Manga", localPath: link },
    ]);
    assert.equal(
      await throughLink.toKavita(path.join(manga, "Series")),
      "/kavita/Manga/Series"
    );
    const direct = createPathTranslator(() => [
      { kavitaPath: "/kavita/Manga", localPath: manga },
    ]);
    assert.equal(
      await direct.toKavita(path.join(link, "Series")),
      "/kavita/Manga/Series"
    );
  });

  it("joins with `/` and keeps the Kavita root as configured, with no remote case rule", async () => {
    const paths = createPathTranslator(() => [
      { kavitaPath: "Z:\\Manga\\", localPath: manga },
    ]);
    assert.equal(
      await paths.toKavita(path.join(manga, "Series")),
      "Z:\\Manga/Series"
    );
  });
});

describe("host roots", () => {
  it("lists each mapping's host folder exactly as configured, in order", () => {
    const configured = [
      `${host("b")}${path.sep}`,
      path.join(host("a"), "nested") + `${path.sep}..${path.sep}x`,
    ];
    const paths = createPathTranslator(() =>
      configured.map((localPath, i) => ({ kavitaPath: `/k/${i}`, localPath }))
    );
    assert.deepEqual(paths.hostRoots(), configured);
    assert.deepEqual(createPathTranslator(() => []).hostRoots(), []);
  });
});

describe("the mapping snapshot", () => {
  it("reads an injected source once, at creation", () => {
    const mappings = [
      { kavitaPath: "/kavita/Manga", localPath: host("first") },
    ];
    let reads = 0;
    const paths = createPathTranslator(() => {
      reads++;
      return mappings;
    });
    mappings[0] = { kavitaPath: "/kavita/Manga", localPath: host("second") };
    mappings.push({ kavitaPath: "/kavita/Doujins", localPath: host("d") });
    assert.equal(paths.toHost("/kavita/Manga/S"), host("first", "S"));
    assert.equal(paths.toHostOrNull("/kavita/Doujins/S"), null);
    assert.deepEqual(paths.hostRoots(), [host("first")]);
    assert.equal(reads, 1);
  });

  it("keeps answering from the downloader settings it was created with after a save", () => {
    setDownloaderSettings({
      ...DEFAULT_DOWNLOADER,
      libraryPathMappings: [
        { kavitaPath: "/kavita/Manga", localPath: host("before") },
      ],
    });
    const before = createPathTranslator();
    setDownloaderSettings({
      ...DEFAULT_DOWNLOADER,
      libraryPathMappings: [
        { kavitaPath: "/kavita/Manga", localPath: host("after") },
      ],
    });
    assert.equal(before.toHost("/kavita/Manga/S"), host("before", "S"));
    assert.deepEqual(before.hostRoots(), [host("before")]);
    const after = createPathTranslator();
    assert.equal(after.toHost("/kavita/Manga/S"), host("after", "S"));
  });
});
