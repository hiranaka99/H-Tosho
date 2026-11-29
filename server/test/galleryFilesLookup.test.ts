import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { readJson } from "./helpers/json.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-gallery-files-"));
const output = path.join(dataDir, "downloads");
process.env.HTOSHO_DATA_DIR = dataDir;
// Dynamic imports are required here: the DB module snapshots HTOSHO_DATA_DIR at module load.
const { initDb } = await import("../src/db/index.js");
const { DEFAULT_DOWNLOADER, setDownloaderSettings } =
  await import("../src/services/settings.js");
const { api } = await import("../src/routes/api.js");
initDb();

test("gallery files are found in a folder named by the 220-character rule", async () => {
  setDownloaderSettings({ ...DEFAULT_DOWNLOADER, downloadDirectory: output });
  const title = `${"あ".repeat(80)}ab`;
  // 253 bytes: the old rule wrote it, the 251-byte budget now cuts the "ab".
  const legacyFolder = path.join(output, `${title} [hitomi-1]`);
  fs.mkdirSync(legacyFolder, { recursive: true });
  fs.writeFileSync(path.join(legacyFolder, "archive.cbz"), "zip");

  const query = new URLSearchParams({
    source: "hitomi",
    galleryId: "1",
    title,
  });
  const body = (await readJson(
    await api.request(`/downloads/gallery-files?${query.toString()}`)
  )) as { files: string[] };

  assert.deepEqual(
    body.files.map((file) => path.relative(output, file)),
    [path.join(`${title} [hitomi-1]`, "archive.cbz")]
  );
});
