/**
 * A Better Edition Search on an installation where the image decoder cannot
 * be loaded, as after a partial install or on an unsupported processor.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { registerHooks } from "node:module";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { scannedChapters } from "./helpers/kavita.js";

registerHooks({
  resolve(specifier, context, next) {
    if (specifier === "sharp")
      throw new Error("Could not load the sharp module\nTry reinstalling it");
    return next(specifier, context);
  },
});
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-no-decoder-"));
process.env.HTOSHO_DATA_DIR = dataDir;
const { closeDb, initDb } = await import("../src/db/index.js");
const { listBetterEditionFinds, runBetterEditionSearch, seriesScope } =
  await import("../src/services/betterEditionSearch.js");
const { describeBetterEditionSearch, readBetterEditionSearchSummary } =
  await import("../src/contracts/betterEditionSearch.js");
const { hasWarnings } = await import("../src/contracts/jobAttention.js");
const { setDoujinFeatures, setKavitaConnection } =
  await import("../src/services/settings.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { buildZip } = await import("../src/downloader/zip.js");
initDb();

const originalFetch = globalThis.fetch;
after(() => {
  globalThis.fetch = originalFetch;
  closeDb();
  fs.rmSync(dataDir, { recursive: true, force: true });
});

test("without an image decoder the search finds titles, fetches no image and says so", async () => {
  setDoujinFeatures(true);
  const seriesDir = path.join(dataDir, "library", "Sample Series");
  fs.mkdirSync(seriesDir, { recursive: true });
  fs.writeFileSync(
    path.join(seriesDir, "lantern.cbz"),
    buildZip([
      {
        name: "ComicInfo.xml",
        data: Buffer.from(
          "<ComicInfo><Title>The Lantern Keeper</Title><Artist>Sample Artist</Artist><LanguageISO>en</LanguageISO></ComicInfo>"
        ),
      },
      { name: "001.jpg", data: Buffer.from("page") },
    ])
  );
  setKavitaConnection({ baseUrl: "https://kavita.example", apiKey: "secret" });
  globalThis.fetch = async (input) => {
    const url = String(input);
    if (url.endsWith("/api/Library/libraries"))
      return Response.json([
        {
          id: 1,
          name: "Doujinshi",
          type: 0,
          folders: [path.dirname(seriesDir)],
        },
      ]);
    if (url.includes("/api/Search/chapters-by-series"))
      return Response.json(scannedChapters(seriesDir));
    if (url.endsWith("/api/Series/42"))
      return Response.json({
        id: 42,
        libraryId: 1,
        name: "Sample Series",
        folderPath: seriesDir,
      });
    throw new Error(`Unexpected network request: ${url}`);
  };
  for (const source of ["hitomi", "nhentai"] as const)
    doujinProviders[source] = {
      ...doujinProviders[source],
      async searchPage() {
        const items = [
          {
            source,
            galleryId: "601",
            title: "The Lantern Keeper [Decensored]",
            artists: ["Sample Artist"],
            language: "english",
            pageCount: 1,
            tags: [],
            coverUrl: "https://t1.nhentai.net/galleries/1/thumb.webp",
          },
        ];
        return { items, total: items.length };
      },
    };
  const lines: string[] = [];

  const summary = await runBetterEditionSearch({
    scope: seriesScope(42),
    log: (_level, message) => lines.push(message),
  });

  const finds = await listBetterEditionFinds();
  assert.equal(finds.length, 2);
  assert.ok(finds.every((find) => find.ownedCopies[0].match === "title"));
  const note =
    "Covers and pages were not compared, because H-Tosho could not load its image decoder";
  assert.ok(
    lines.includes(`${note}: Could not load the sharp module`),
    lines.join("\n")
  );
  const recorded = readBetterEditionSearchSummary(
    JSON.parse(JSON.stringify(summary))
  );
  assert.ok(recorded);
  assert.ok(describeBetterEditionSearch(recorded).includes(note));
  assert.equal(hasWarnings(summary), false);
});
