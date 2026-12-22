import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";

test("post-edit rescan resolves only same-name series folders with bounded concurrency", async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-rescan-"));
  process.env.HTOSHO_DATA_DIR = path.join(root, "data");
  const target = path.join(root, "local", "Edited");
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(path.dirname(target), path.join(root, "alias"), "junction");

  // Install before loading the promisified callback realpath used by the app.
  const realpath = fs.realpath;
  const reads: string[] = [];
  let active = 0;
  let peak = 0;
  t.mock.method(
    fs,
    "realpath",
    (
      file: string,
      callback: (error: NodeJS.ErrnoException | null, resolved?: string) => void
    ) => {
      reads.push(file);
      peak = Math.max(peak, ++active);
      realpath(file, (error, resolved) => {
        active--;
        callback(error, resolved);
      });
    }
  );
  const { initDb, closeDb } = await import("../src/db/index.js");
  const { setDownloaderSettings, getDownloaderSettings, setKavitaConnection } =
    await import("../src/services/settings.js");
  const { rescanLibraryContainingDir } =
    await import("../src/kavita/libraryOperations.js");
  initDb();
  t.after(() => {
    closeDb();
    fs.rmSync(root, { recursive: true, force: true });
  });
  setKavitaConnection({ baseUrl: "https://kavita.test", apiKey: "test" });
  setDownloaderSettings({
    ...getDownloaderSettings(),
    libraryPathMappings: [{ kavitaPath: "/remote", localPath: root }],
  });
  const folders = [
    ...Array.from({ length: 30 }, (_, i) => "/remote/Other" + i),
    ...Array.from({ length: 18 }, (_, i) => "/remote/Parent" + i + "/Edited"),
    "/remote/alias/Edited/",
  ];
  let scanned: number | undefined;
  t.mock.method(
    globalThis,
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith("/Library/libraries"))
        return Response.json([
          { id: 1, name: "Library", folders: ["/remote"] },
        ]);
      if (url.includes("/Series/all-v2"))
        return Response.json(
          folders.map((folderPath, i) => ({
            id: i + 1,
            libraryId: 1,
            name: "Title",
            folderPath,
          }))
        );
      if (url.endsWith("/Series/scan")) {
        scanned = JSON.parse(String(init?.body)).seriesId;
        return Response.json({});
      }
      throw new Error(url);
    }
  );
  const logs: string[] = [];
  await rescanLibraryContainingDir(target, (_, message) => logs.push(message));
  assert.equal(scanned, folders.length, logs.join("\n"));
  assert.equal(
    reads.filter((file) => path.basename(file).startsWith("Other")).length,
    0
  );
  assert.equal(
    reads.filter((file) => path.basename(file) === "Edited").length,
    20
  );
  assert.ok(peak > 1 && peak <= 16);
});
