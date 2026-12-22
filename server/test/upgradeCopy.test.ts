/**
 * The database copy written before an upgrade: when it is made, what it holds,
 * who can read it, how many are kept, and what happens when it can't be written.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, beforeEach, test } from "node:test";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-upgrade-copy-"));
process.env.HTOSHO_DATA_DIR = dataDir;
const dbFile = path.join(dataDir, "htosho.db");
const backupsDir = path.join(dataDir, "backups");

// Dynamic import is required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { closeDb, initDb } = await import("../src/db/index.js");

beforeEach(() => {
  closeDb();
  for (const entry of fs.readdirSync(dataDir))
    fs.rmSync(path.join(dataDir, entry), { recursive: true, force: true });
});

after(() => {
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

/** Take the database back to schema version 24, before Better Edition finds were stored. */
function makeOutdated(note: string): void {
  const db = new Database(dbFile);
  migrateSchema(db);
  db.exec(
    "DROP TABLE better_edition_finds; DELETE FROM schema_migrations WHERE version >= 25"
  );
  db.prepare(
    "INSERT OR REPLACE INTO key_value_store (key, value_json) VALUES ('note', ?)"
  ).run(note);
  db.close();
}

const copies = (): string[] =>
  fs.existsSync(backupsDir) ? fs.readdirSync(backupsDir).toSorted() : [];

/** What a database file holds that tells the old state from the upgraded one. */
function contents(file: string) {
  const db = new Database(file, { readonly: true });
  try {
    return {
      integrity: db.pragma("integrity_check", { simple: true }),
      version: db
        .prepare("SELECT max(version) FROM schema_migrations")
        .pluck()
        .get(),
      hasFindsTable: Boolean(
        db
          .prepare(
            "SELECT 1 FROM sqlite_master WHERE name = 'better_edition_finds'"
          )
          .get()
      ),
      note: db
        .prepare("SELECT value_json FROM key_value_store WHERE key = 'note'")
        .pluck()
        .get(),
    };
  } finally {
    db.close();
  }
}

/** Start the real server on the data folder, for the cases where it must not come up. */
const startServer = () =>
  spawnSync(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: path.resolve(import.meta.dirname, ".."),
    env: { ...process.env, HTOSHO_DATA_DIR: dataDir, PORT: "0" },
    encoding: "utf8",
    timeout: 60_000,
  });

test("an upgrade first copies the database as it was", () => {
  makeOutdated("before the upgrade");
  initDb();
  closeDb();

  const [copy, ...others] = copies();
  assert.deepEqual(others, []);
  assert.deepEqual(contents(path.join(backupsDir, copy)), {
    integrity: "ok",
    version: 24,
    hasFindsTable: false,
    note: "before the upgrade",
  });
  assert.equal(contents(dbFile).hasFindsTable, true);
});

test("a new database, or one with nothing to upgrade, is not copied", () => {
  initDb();
  closeDb();
  assert.deepEqual(copies(), [], "a new database");

  initDb();
  closeDb();
  assert.deepEqual(copies(), [], "a restart without pending migrations");
});

test(
  "only the owner can read the copy",
  { skip: process.platform === "win32" && "Windows has no file modes" },
  () => {
    makeOutdated("private");
    initDb();
    const [copy] = copies();
    assert.equal(fs.statSync(path.join(backupsDir, copy)).mode & 0o777, 0o600);
    assert.equal(fs.statSync(backupsDir).mode & 0o777, 0o700);
  }
);

test("only the last two copies are kept, and other files are left alone", () => {
  for (const note of ["first", "second", "third"]) {
    fs.rmSync(dbFile, { force: true });
    makeOutdated(note);
    initDb();
    closeDb();
    fs.writeFileSync(path.join(backupsDir, "my own backup.db"), "mine");
  }
  assert.deepEqual(
    copies()
      .filter((name) => name !== "my own backup.db")
      .map((name) => contents(path.join(backupsDir, name)).note),
    ["second", "third"]
  );
  assert.ok(copies().includes("my own backup.db"));
});

test("a copy is kept even when the clock went back since the earlier ones", () => {
  fs.mkdirSync(backupsDir);
  for (const day of ["01", "02"])
    fs.writeFileSync(
      path.join(backupsDir, `htosho-2099-01-${day}T00-00-00-000Z.db`),
      ""
    );
  makeOutdated("new");
  initDb();
  const [copy, ...others] = copies();
  assert.equal(contents(path.join(backupsDir, copy)).note, "new");
  assert.deepEqual(others, ["htosho-2099-01-02T00-00-00-000Z.db"]);
});

test("restarts after a failing upgrade keep copying the data from before it", () => {
  makeOutdated("before the upgrade");
  const db = new Database(dbFile);
  // Migrations 25 and 26 work, 27 updates every watch and fails here.
  db.exec(`INSERT INTO watched_searches (id, source, query, display_name)
      VALUES (1, 'hitomi', 'artist:kept', 'Kept watch');
    CREATE TRIGGER fail_upgrade BEFORE UPDATE ON watched_searches
      BEGIN SELECT RAISE(ABORT, 'this migration fails'); END`);
  db.close();

  for (let start = 0; start < 3; start++)
    assert.match(startServer().stderr, /this migration fails/);

  assert.equal(copies().length, 2);
  for (const copy of copies()) {
    const { version, hasFindsTable } = contents(path.join(backupsDir, copy));
    assert.deepEqual(
      { version, hasFindsTable },
      { version: 24, hasFindsTable: false }
    );
  }
});

test("nothing is upgraded, and no partial copy stays, when writing the copy fails", (t) => {
  makeOutdated("untouched");
  const before = fs.readFileSync(dbFile);
  t.mock.method(fs, "fsyncSync", () => {
    throw new Error("ENOSPC: no space left on device, fsync");
  });
  assert.throws(() => initDb(), /no space left on device/);
  assert.deepEqual(copies(), []);
  assert.ok(fs.readFileSync(dbFile).equals(before));
});

test("H-Tosho exits before changing anything and names the folder and the reason", () => {
  makeOutdated("untouched");
  const before = fs.readFileSync(dbFile);
  fs.writeFileSync(backupsDir, "a file where the folder should be");

  const { status, stdout, stderr } = startServer();
  assert.equal(status, 1);
  assert.doesNotMatch(stdout, /listening/);
  assert.ok(stderr.includes(backupsDir), stderr);
  assert.match(stderr, /EEXIST/);
  assert.match(stderr, /has not been changed/);
  assert.doesNotMatch(stderr, /^\s+at /m, "a message, not a stack trace");
  assert.ok(fs.readFileSync(dbFile).equals(before));
});
