import assert from "node:assert/strict";
import { buildZip } from "../src/downloader/zip.js";
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { coverImage } from "./fixtures/coverImage.js";
import { fakeKavita } from "./helpers/scanKavita.js";
import { readJson } from "./helpers/json.js";

process.env.HTOSHO_DATA_DIR = mkdtempSync(path.join(tmpdir(), "htosho-undo-"));
const { initDb } = await import("../src/db/index.js");
initDb();
const { setKavitaConnection, setProviderSetting } =
  await import("../src/services/settings.js");
const { getProvider } = await import("../src/providers/registry.js");
const { jobQueue } = await import("../src/jobs/queue.js");
const { runJob } = await import("../src/jobs/executor.js");
const { api } = await import("../src/routes/api.js");
const original = globalThis.fetch;
after(() => {
  globalThis.fetch = original;
});
setKavitaConnection({ baseUrl: "https://kavita.test", apiKey: "key" });
for (const id of ["anilist", "mangadex", "myanimelist"])
  setProviderSetting(id, { enabled: id === "anilist" });
const provider = getProvider("anilist")!;
provider.search = async (title) => [
  { providerId: "anilist", providerSeriesId: title, title, type: "MANGA" },
];
provider.getSeriesMetadata = async (id) => ({
  providerId: "anilist",
  providerSeriesId: id,
  title: id === "Series 51" ? "Series 51!" : id,
  ...(id === "Series 41" || id === "Series 42"
    ? { coverUrl: "https://images.test/cover.png" }
    : {}),
  summary: "Matched summary",
  genres: ["Drama"],
  tags: [],
  writers: [],
  artists: [],
});
jobQueue.registerHandler(runJob);
const folder = mkdtempSync(path.join(tmpdir(), "undo-library-"));
async function match(ids: number[]) {
  const kavita = fakeKavita({ 1: ids }, "install", {
    folder,
    details: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          series: {
            nameLocked: false,
            coverImage: "cover.png",
            coverImageLocked: false,
          },
          metadata: { summary: "Original " + id, summaryLocked: false },
        },
      ])
    ),
  });
  const image = { current: coverImage() };
  globalThis.fetch = async (input, init) => {
    const url = String(input);
    if (url.includes("/Search/chapters-by-series?"))
      return Response.json([
        { files: [{ filePath: path.join(folder, "51", "1.cbz") }] },
      ]);
    if (url.endsWith("/Upload/upload-by-url")) return Response.json("new.png");
    if (url.includes("/Image/cover-upload?"))
      return new Response(new Uint8Array(coverImage(11, 125, 102)));
    if (url.includes("/Image/series-cover?"))
      return new Response(new Uint8Array(image.current), {
        headers: { "content-type": "image/png" },
      });
    if (url.endsWith("/Upload/series")) {
      image.current = coverImage(11, 125, 102);
      return Response.json({});
    }
    return kavita.fetch(input, init);
  };
  const settled = Promise.withResolvers<void>();
  const stop = jobQueue.onSettled(() => {
    stop();
    settled.resolve();
  });
  const id = jobQueue.enqueue("match-library", { libraryId: 1 });
  await settled.promise;
  assert.equal(jobQueue.get(id)?.status, "completed");
  return { kavita, image, route: `/jobs/${id}` };
}
test("a finished matching Task previews prior values without writing to Kavita", async () => {
  const { kavita, route } = await match([11]);
  assert.match(JSON.stringify(kavita.writes), /Matched summary/);
  kavita.writes.length = 0;
  assert.equal(
    (await readJson(await api.request(route))).job.canPreviewUndo,
    true
  );
  const response = await api.request(route + "/undo-preview");
  assert.equal(response.status, 200);
  const { items } = await readJson(response);
  assert.equal(items.length, 1);
  assert.equal(items[0].seriesId, 11);
  assert.equal(items[0].skipReason, null);
  assert.equal(
    items[0].fields.find(
      (field: { field: string }) => field.field === "summary"
    ).before.value,
    "Original 11"
  );
  assert.deepEqual(kavita.writes, []);
});

test("later edits anywhere in the series skip it, while newly protected fields stay", async () => {
  const { kavita, route } = await match([21, 22]);
  const { saveFieldPolicy } = await import("../src/services/fieldPolicies.js");
  await saveFieldPolicy(21, ["summary"], 0);
  kavita.state.details[22].metadata = {
    ...kavita.state.details[22].metadata,
    language: "fr",
  };
  const { items } = await readJson(await api.request(route + "/undo-preview"));
  assert.equal(
    items[0].fields.find((f: { field: string }) => f.field === "summary")
      .protected,
    true
  );
  assert.equal(items[0].skipReason, null);
  assert.match(items[1].skipReason, /edited since/i);
});

test("a large run pages beyond the Task sample, retaining names when history expires", async () => {
  const ids = Array.from({ length: 205 }, (_, index) => index + 100);
  const { route, kavita } = await match(ids);
  const { schema, getDb } = await import("../src/db/index.js");
  const { eq } = await import("drizzle-orm");
  getDb()
    .delete(schema.metadataOperations)
    .where(eq(schema.metadataOperations.seriesId, 304))
    .run();
  let reads = 0;
  globalThis.fetch = async (input, init) => {
    reads++;
    return kavita.fetch(input, init);
  };
  const seen: number[] = [];
  let page = await readJson(await api.request(route + "/undo-preview"));
  assert.ok(page.nextCursor && reads <= 50);
  for (;;) {
    seen.push(...page.items.map((row: { seriesId: number }) => row.seriesId));
    if (!page.nextCursor) break;
    page = await readJson(
      await api.request(route + "/undo-preview?after=" + page.nextCursor)
    );
  }
  assert.deepEqual(seen, ids);
  assert.equal(page.items.at(-1).name, "Series 304");
  assert.match(page.items.at(-1).skipReason, /history/i);
});
test("no preview for a run without applies or on another server", async () => {
  const empty = await match([]);
  assert.equal((await api.request(empty.route + "/undo-preview")).status, 409);
  const { route } = await match([35]);
  setKavitaConnection(
    { baseUrl: "https://another.test", apiKey: "key" },
    false
  );
  assert.equal((await api.request(route + "/undo-preview")).status, 404);
  setKavitaConnection({ baseUrl: "https://kavita.test", apiKey: "key" }, false);
  assert.ok((await readJson(await api.request(route))).job.canPreviewUndo);
});

const first = async (route: string) =>
  (await readJson(await api.request(route + "/undo-preview"))).items[0];

test("only retained covers can come back and a later cover edit skips the series", async () => {
  delete process.env.HTOSHO_COVER_HISTORY_LIMIT_MIB;
  const disabled = await match([41]);
  const unavailable = await first(disabled.route);
  assert.equal(unavailable.covers.length, 0);
  assert.equal(unavailable.unavailableCovers, 1);
  process.env.HTOSHO_COVER_HISTORY_LIMIT_MIB = "256";
  const { route, image } = await match([42]);
  const saved = await first(route);
  assert.equal(saved.covers[0].name, "Series cover");
  image.current = coverImage(11, 22, 33);
  assert.match((await first(route)).skipReason, /edited since/i);
});

test("paired title preview verifies the archives and skips later file edits", async () => {
  mkdirSync(path.join(folder, "51"));
  const file = path.join(folder, "51", "1.cbz");
  const originalFile = buildZip([
    {
      name: "ComicInfo.xml",
      data: Buffer.from("<ComicInfo><Series>Series 51</Series></ComicInfo>"),
    },
    { name: "1.jpg", data: Buffer.from("page") },
  ]);
  writeFileSync(file, originalFile);
  const { route } = await match([51]);
  const matched = readFileSync(file);
  assert.notDeepEqual(matched, originalFile);
  const preview = async () =>
    (await readJson(await api.request(route + "/undo-preview"))).items[0];
  const row = await preview();
  assert.equal(row.skipReason, null);
  assert.equal(row.archiveCount, 1);
  assert.deepEqual(readFileSync(file), matched);
  writeFileSync(file, originalFile);
  assert.match((await preview()).skipReason, /archive/i);
});

test("a later match takes precedence even if its final values look identical", async () => {
  const { route } = await match([61]);
  const later = await match([61]);
  assert.ok(
    (await readJson(await api.request(later.route))).job.canPreviewUndo
  );
  const { items } = await readJson(await api.request(route + "/undo-preview"));
  assert.match(items[0].skipReason, /edited since/i);
});
