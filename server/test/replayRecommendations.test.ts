import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { migrateSchema } from "../src/db/migrations.js";
import { makeTempDir } from "./helpers/tempDir.js";

const script = fileURLToPath(
  new URL("../scripts/replayRecommendations.ts", import.meta.url)
);
const replay = (file: string) =>
  promisify(execFile)(process.execPath, [
    "--import",
    "tsx",
    script,
    file,
    "--offline",
  ]);

test("the replay ranks hidden downloads and leaves the database as it was", async (t) => {
  const dir = makeTempDir("htosho-replay-test-", t);
  const file = path.join(dir, "htosho.db");
  const sqlite = new Database(file);
  migrateSchema(sqlite);
  await assert.rejects(replay(file), /Not enough history yet/);

  const owned = sqlite.prepare(
    "INSERT INTO gallery_tags (source, gallery_id, title, tags_json) VALUES ('hitomi', ?, 'Owned', ?)"
  );
  const shown = sqlite.prepare(
    "INSERT INTO recommendation_history (source, gallery_id, served_date, item_json) VALUES ('hitomi', ?, '2026-01-01', ?)"
  );
  for (let i = 0; i < 40; i++) {
    owned.run(`o${i}`, JSON.stringify([{ name: "elf", ns: "female" }]));
    const tags = ["orc", `other ${i}`];
    shown.run(
      `s${i}`,
      JSON.stringify({
        source: "hitomi",
        galleryId: `s${i}`,
        title: "Shown",
        artists: [],
        tags,
        reasons: [],
      })
    );
  }
  sqlite.close();
  const before = fs.readFileSync(file);
  const { stdout } = await replay(file);
  assert.match(stdout, /8 most recent downloads among 40 picks/);
  assert.match(stdout, /Current scoring[^\n]*100%/);
  assert.deepEqual(fs.readFileSync(file), before);
});
