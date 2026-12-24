import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fakeKavita, scanJob } from "./helpers/scanKavita.js";

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "htosho-shared-title-"));
process.env.HTOSHO_DATA_DIR = dataDir;

// The DB module reads HTOSHO_DATA_DIR at module initialization, so these test imports must follow the environment setup.
const { initDb } = await import("../src/db/index.js");
const { buildZip } = await import("../src/downloader/zip.js");
const { parseComicInfo } = await import("../src/downloader/comicinfo.js");
const { readComicInfo } = await import("../src/lib/cbz.js");
const {
  DEFAULT_DOWNLOADER,
  setDownloaderSettings,
  setKavitaConnection,
  setProviderSetting,
} = await import("../src/services/settings.js");
const { recordLibraryBaseline } =
  await import("../src/services/libraryBaselines.js");
const { runJob } = await import("../src/jobs/executor.js");
const { kavitaScanTiming } = await import("../src/kavita/libraryOperations.js");
const { getProvider } = await import("../src/providers/registry.js");

initDb();
Object.assign(kavitaScanTiming, { pollMs: 1, graceMs: 5, settleMs: 1 });
const provider = getProvider("anilist")!;
const originals = {
  fetch: globalThis.fetch,
  search: provider.search,
  getSeriesMetadata: provider.getSeriesMetadata,
};

const TITLE = "Harbor Lights";
before(() => {
  for (const id of ["anilist", "mangadex", "myanimelist"])
    setProviderSetting(id, { enabled: id === "anilist" });
  // Only "harbor lights" has a candidate, and it is certain.
  provider.search = async (query) =>
    query.toLowerCase() === TITLE.toLowerCase()
      ? [
          {
            providerId: "anilist",
            providerSeriesId: "1",
            title: TITLE,
            type: "MANGA",
          },
        ]
      : [];
  provider.getSeriesMetadata = async (id) => ({
    providerId: "anilist",
    providerSeriesId: id,
    title: TITLE,
    description: "From the provider",
    genres: [],
    tags: [],
    writers: [],
    artists: [],
  });
});
after(() => {
  globalThis.fetch = originals.fetch;
  provider.search = originals.search;
  provider.getSeriesMetadata = originals.getSeriesMetadata;
});

const OLD_TITLE = "harbor lights";
const OTHER_TITLE = "Quiet Orchard";

function archive(file: string, series: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(
    file,
    buildZip([
      { name: "001.jpg", data: Buffer.from(file) },
      {
        name: "ComicInfo.xml",
        data: Buffer.from(`<ComicInfo><Series>${series}</Series></ComicInfo>`),
      },
    ])
  );
  return file;
}
const seriesOf = async (file: string) =>
  parseComicInfo((await readComicInfo(file))!).fields.Series;

let server = 0;
/** Two series, 1 and 2, whose folder Kavita reports as the artist's. */
function connect(
  root: string,
  folderPath: string,
  files: Record<1 | 2, string[]>
) {
  // A server of its own: an earlier test's series 1 is already matched.
  const installId = `install-${++server}`;
  const baseUrl = `https://kavita-${server}.example`;
  const kavita = fakeKavita({ 1: [1, 2] }, installId, {
    names: { 1: OLD_TITLE, 2: OTHER_TITLE },
    folder: root,
    details: {
      1: { series: { folderPath }, files: files[1] },
      2: { series: { folderPath }, files: files[2] },
    },
  });
  globalThis.fetch = kavita.fetch as typeof fetch;
  setKavitaConnection({ baseUrl, apiKey: "key", installId });
  setDownloaderSettings(DEFAULT_DOWNLOADER);
  // The library was empty when a scan first saw it, so both series are new.
  recordLibraryBaseline(1, []);
  const logs: { level: string; message: string }[] = [];
  return {
    logs,
    renamed: () =>
      kavita.writes.flatMap(({ url, body }) =>
        url.endsWith("/Series/update") ? [body as { name: string }] : []
      ),
    run: (...job: Parameters<typeof scanJob>) =>
      runJob(scanJob(...job), (level, message) => {
        logs.push({ level, message });
      }),
  };
}

const tasks: [name: string, job: Parameters<typeof scanJob>][] = [
  ["a scheduled scan", ["scan-new", {}]],
  [
    "Apply & Sync",
    [
      "apply-series",
      { seriesId: 1, providerId: "anilist", providerSeriesId: "1" },
    ],
  ],
];

for (const [name, job] of tasks) {
  test(`${name} writes a new title only into the matched series' files of a shared folder`, async () => {
    const root = path.join(dataDir, `Shared ${job[0]}`);
    const dir = path.join(root, "Artist");
    const own = archive(path.join(dir, "Work A", "Chapter 1.cbz"), OLD_TITLE);
    const other = archive(
      path.join(dir, "Work B", "Chapter 1.cbz"),
      OTHER_TITLE
    );
    const unscanned = archive(path.join(dir, "New.cbz"), "Paper Lanterns");
    const kept = [other, unscanned].map((file) => fs.readFileSync(file));
    const kavita = connect(root, dir, { 1: [own], 2: [other] });

    const result = await kavita.run(...job);

    assert.equal(result.matched, 1);
    assert.equal(await seriesOf(own), TITLE);
    assert.deepEqual(
      kavita.renamed().map((body) => body.name),
      [TITLE]
    );
    assert.deepEqual(
      [other, unscanned].map((file) => fs.readFileSync(file)),
      kept,
      "the other files are not rewritten"
    );
    assert.ok(
      kavita.logs.some(
        ({ level, message }) =>
          level === "info" && /2 other \.cbz files .* kept/.test(message)
      )
    );
    assert.ok(!kavita.logs.some(({ level }) => level === "warn"));
  });

  test(`${name} leaves the title alone when the series' files cannot be identified`, async () => {
    const root = path.join(dataDir, `Unidentified ${job[0]}`);
    const dir = path.join(root, "Artist");
    const files = ["Work A", "Work B"].map((work) =>
      archive(path.join(dir, work, "Chapter 1.cbz"), work)
    );
    const kavita = connect(root, dir, {
      1: [path.join(dataDir, "Not mounted", "Chapter 1.cbz")],
      2: [files[1]],
    });

    const result = await kavita.run(...job);

    assert.equal(result.matched, 1);
    assert.deepEqual(await Promise.all(files.map(seriesOf)), [
      "Work A",
      "Work B",
    ]);
    assert.deepEqual(
      kavita.renamed().filter((body) => body.name === TITLE),
      []
    );
    assert.ok(
      kavita.logs.some(
        ({ level, message }) =>
          level === "warn" &&
          /Title was not changed\. Kavita does not list any file/.test(message)
      )
    );
  });
}

test("a scheduled scan titles every file of a series with a folder of its own", async () => {
  const root = path.join(dataDir, "Own folder");
  const dir = path.join(root, "Harbor");
  const files = [1, 2].map((n) =>
    archive(path.join(dir, `Volume ${n}`, `Chapter ${n}.cbz`), OLD_TITLE)
  );
  const kavita = connect(root, dir, { 1: files, 2: [] });
  await kavita.run("scan-new", {});
  assert.deepEqual(await Promise.all(files.map(seriesOf)), [TITLE, TITLE]);
  assert.ok(!kavita.logs.some(({ message }) => /other \.cbz/.test(message)));
});
