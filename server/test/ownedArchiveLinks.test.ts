import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";
import { buildZip } from "../src/downloader/zip.js";
import { readJson } from "./helpers/json.js";

const tmpRoot = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-owned-archive-links-")
);
process.env.HTOSHO_DATA_DIR = path.join(tmpRoot, "data");
const libraryDir = path.join(tmpRoot, "library");
fs.mkdirSync(libraryDir, { recursive: true });

// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { closeDb, initDb, getDb, schema } = await import("../src/db/index.js");
const {
  findDuplicateReports,
  findOwnedWorkKeys,
  invalidateDuplicateLibrary,
  lookupLibraryMatches,
} = await import("../src/services/galleryDuplicates.js");
const { DEFAULT_DOWNLOADER, setDoujinFeatures, setDownloaderSettings } =
  await import("../src/services/settings.js");
const { api } = await import("../src/routes/api.js");

initDb();
setDoujinFeatures(true);

const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64"
);

async function makeCbz(
  relativePath: string,
  comicInfoXml?: string
): Promise<string> {
  const fullPath = path.join(libraryDir, relativePath);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  const entries = [
    { name: "001.png", data: TINY_PNG },
    ...(comicInfoXml
      ? [{ name: "ComicInfo.xml", data: Buffer.from(comicInfoXml, "utf8") }]
      : []),
  ];
  fs.writeFileSync(fullPath, buildZip(entries));
  return fullPath;
}

function seedRecommendation(
  items: {
    source: "hitomi" | "nhentai" | "ehentai";
    galleryId: string;
    title: string;
    artists: string[];
    tags: string[];
    pageCount?: number;
  }[]
) {
  const date = "2026-01-01";
  const now = new Date().toISOString();
  getDb()
    .insert(schema.keyValueStore)
    .values({
      key: `recommendations-v2:${date}`,
      valueJson: JSON.stringify({
        date,
        generatedAt: now,
        mode: "library",
        profile: { artists: [], tags: [], series: [], language: null },
        items: items.map((item) => ({ ...item, reasons: [] })),
        reserve: [],
        repeatedCount: 0,
        degradedReason: "insufficient-eligible",
      }),
    })
    .run();
}

beforeEach(() => {
  const db = getDb();
  for (const table of [
    schema.galleryTags,
    schema.ownedGalleries,
    schema.ownedArchiveLinks,
    schema.downloadQueue,
    schema.dismissedGalleries,
    schema.recommendationHistory,
    schema.untaggedArchives,
    schema.keyValueStore,
  ])
    db.delete(table).run();
  setDoujinFeatures(true);
  setDownloaderSettings({
    ...DEFAULT_DOWNLOADER,
    downloadDirectory: libraryDir,
  });
  invalidateDuplicateLibrary();
});

after(() => {
  closeDb();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("migration 45 creates owned_archive_links when upgrading from schema version 44", () => {
  const sqlite = new Database(":memory:");
  migrateSchema(sqlite);
  sqlite.exec(`
    DROP TABLE owned_archive_links;
    DELETE FROM schema_migrations WHERE version >= 45;
  `);
  migrateSchema(sqlite);
  const table = sqlite
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'owned_archive_links'"
    )
    .get();
  assert.ok(table, "owned_archive_links table is created by migration 45");
});

test("dismissing with Already have it and a local archive marks the gallery In library in search, and Undo removes the link", async () => {
  const untaggedArchive = await makeCbz("Shelf/My Local Copy.cbz");
  seedRecommendation([
    {
      source: "hitomi",
      galleryId: "777001",
      title: "Lantern Keepers",
      artists: ["mana"],
      tags: ["elf"],
      pageCount: 24,
    },
  ]);

  const incoming = {
    source: "hitomi" as const,
    galleryId: "777001",
    title: "Lantern Keepers",
    artists: ["mana"],
    pageCount: 24,
  };

  // Before linking: search sees no library match.
  const before = await lookupLibraryMatches([incoming]);
  assert.equal(before.reports[0].matches.length, 0);

  // Refuses archivePath when reason is not "owned".
  const badReason = await api.request("/recommendations/dismiss", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      source: "hitomi",
      galleryId: "777001",
      reason: "disliked",
      archivePath: untaggedArchive,
    }),
  });
  assert.equal(badReason.status, 400);

  // Refuses missing or non-cbz archive paths without dismissing the gallery.
  const missingFile = await api.request("/recommendations/dismiss", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      source: "hitomi",
      galleryId: "777001",
      reason: "owned",
      archivePath: path.join(libraryDir, "does-not-exist.cbz"),
    }),
  });
  assert.equal(missingFile.status, 400);
  assert.equal(
    getDb().select().from(schema.dismissedGalleries).all().length,
    0
  );

  // Valid link succeeds and persists both dismissal and archive link.
  const linkedResponse = await api.request("/recommendations/dismiss", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      source: "hitomi",
      galleryId: "777001",
      reason: "owned",
      archivePath: untaggedArchive,
    }),
  });
  assert.equal(linkedResponse.status, 200);
  const body = await readJson(linkedResponse);
  assert.equal(
    (body.linkedArchive as { fileName: string } | null)?.fileName,
    "My Local Copy.cbz"
  );

  // Search lookup reports the gallery as confirmed In library pointing to the linked .cbz.
  const afterLink = await lookupLibraryMatches([incoming]);
  assert.equal(afterLink.reports[0].matches.length, 1);
  assert.equal(afterLink.reports[0].matches[0].confirmed, true);
  assert.equal(afterLink.reports[0].matches[0].status, "In library");
  assert.equal(
    path.basename(afterLink.reports[0].matches[0].path ?? ""),
    "My Local Copy.cbz"
  );
  assert.deepEqual(afterLink.reports[0].matches[0].reasons, [
    "Linked to your library copy",
  ]);

  // Download duplicate checks and owned-work exclusion also recognize the link.
  const dup = await findDuplicateReports([incoming]);
  assert.equal(dup.reports[0].matches[0].confirmed, true);
  assert.equal(dup.reports[0].matches[0].status, "In library");
  assert.ok((await findOwnedWorkKeys([incoming])).has("hitomi:777001"));

  // Undoing the dismissal removes both the dismissal and the archive link.
  const undo = await api.request("/recommendations/undo-dismiss", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ source: "hitomi", galleryId: "777001" }),
  });
  assert.equal(undo.status, 200);
  assert.equal(getDb().select().from(schema.ownedArchiveLinks).all().length, 0);
  const afterUndo = await lookupLibraryMatches([incoming]);
  assert.equal(afterUndo.reports[0].matches.length, 0);
});

test("a linked archive stops showing as In library if the .cbz file is deleted from disk", async () => {
  const archive = await makeCbz("Removable/Temporary Copy.cbz");
  seedRecommendation([
    {
      source: "hitomi",
      galleryId: "777002",
      title: "Temporary Story",
      artists: ["sora"],
      tags: ["magic"],
    },
  ]);

  const res = await api.request("/recommendations/dismiss", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      source: "hitomi",
      galleryId: "777002",
      reason: "owned",
      archivePath: archive,
    }),
  });
  assert.equal(res.status, 200);

  const incoming = {
    source: "hitomi" as const,
    galleryId: "777002",
    title: "Temporary Story",
    artists: ["sora"],
  };
  assert.equal(
    (await lookupLibraryMatches([incoming])).reports[0].matches.length,
    1
  );

  fs.unlinkSync(archive);
  invalidateDuplicateLibrary();

  assert.equal(
    (await lookupLibraryMatches([incoming])).reports[0].matches.length,
    0
  );
  assert.equal(
    (await findOwnedWorkKeys([incoming])).has("hitomi:777002"),
    false
  );
});

test("library-archives endpoint lists tagged and untagged archives, suggests close matches, and filters by query", async () => {
  await makeCbz(
    "Mana/The Lantern Keeper.cbz",
    `<ComicInfo><Title>The Lantern Keeper</Title><Artist>mana</Artist></ComicInfo>`
  );
  await makeCbz("Other/Untagged Mystery.cbz");
  seedRecommendation([
    {
      source: "hitomi",
      galleryId: "777003",
      title: "Lantern Keepers",
      artists: ["mana"],
      tags: ["elf"],
    },
  ]);

  const initial = await api.request(
    "/recommendations/library-archives?source=hitomi&galleryId=777003"
  );
  assert.equal(initial.status, 200);
  const initialBody = (await readJson(initial)) as {
    archives: { fileName: string; suggested?: boolean; folder: string }[];
    total: number;
    suggestedCount: number;
  };
  assert.equal(initialBody.total >= 2, true);
  assert.equal(initialBody.suggestedCount, 1);
  assert.equal(initialBody.archives[0].fileName, "The Lantern Keeper.cbz");
  assert.equal(initialBody.archives[0].suggested, true);
  assert.ok(
    initialBody.archives.some((a) => a.fileName === "Untagged Mystery.cbz")
  );

  const filtered = await api.request(
    "/recommendations/library-archives?source=hitomi&galleryId=777003&q=mystery"
  );
  assert.equal(filtered.status, 200);
  const filteredBody = (await readJson(filtered)) as {
    archives: { fileName: string }[];
    total: number;
  };
  assert.equal(filteredBody.total, 1);
  assert.equal(filteredBody.archives[0].fileName, "Untagged Mystery.cbz");
});
