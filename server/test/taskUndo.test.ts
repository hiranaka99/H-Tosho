import assert from "node:assert/strict";
import { buildZip } from "../src/downloader/zip.js";
import { mkdirSync, writeFileSync, readFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { coverImage } from "./fixtures/coverImage.js";
import { webAppHeaders } from "./helpers/webApp.js";
import { fakeKavita, scanJob } from "./helpers/scanKavita.js";
import { readJson } from "./helpers/json.js";

process.env.HTOSHO_DATA_DIR = mkdtempSync(path.join(tmpdir(), "htosho-undo-"));
const { initDb, getDb, schema } = await import("../src/db/index.js");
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
  title: ["Series 51", "Series 71", "Series 96"].includes(id) ? id + "!" : id,
  ...(["Series 41", "Series 42", "Series 84", "Series 85"].includes(id)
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
async function match(ids: number[], sync = false) {
  const kavita = fakeKavita({ 1: ids }, "install", {
    folder,
    details: Object.fromEntries(
      ids.map((id) => [
        id,
        {
          series: {
            nameLocked: false,
            localizedName: null,
            sortName: null,
            localizedNameLocked: false,
            sortNameLocked: false,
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
        {
          files: [
            {
              filePath: path.join(folder, String(ids[0]), "1.cbz"),
            },
          ],
        },
      ]);
    if (ids.includes(96) && url.endsWith("/Series/update"))
      return Response.json({}, { status: 400 });
    if (url.endsWith("/Upload/upload-by-url")) return Response.json("new.png");
    if (url.includes("/Image/cover-upload?"))
      return new Response(new Uint8Array(coverImage(11, 125, 102)));
    if (url.includes("/Image/series-cover?"))
      return new Response(new Uint8Array(image.current), {
        headers: { "content-type": "image/png" },
      });
    if (url.endsWith("/Upload/series")) {
      const body = JSON.parse(String(init?.body)) as { url: string };
      image.current = Buffer.from(body.url, "base64");
      return Response.json({});
    }
    return kavita.fetch(input, init);
  };
  const settled = Promise.withResolvers<void>();
  const stop = jobQueue.onSettled(() => {
    stop();
    settled.resolve();
  });
  const id = sync
    ? jobQueue.enqueue("sync-series", { seriesIds: ids })
    : jobQueue.enqueue("match-library", { libraryId: 1 });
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
  assert.equal(unavailable.skipReason, null);
  Object.assign(disabled.kavita.state.details[41].series!, {
    coverImage: "changed.png",
  });
  assert.match((await first(disabled.route)).skipReason, /edited since/i);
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
  const { route, kavita } = await match([51]);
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
  kavita.written.clear();
  const result = await undo(route, [row]);
  assert.equal(result.result.skipped, 1);
  assert.deepEqual(readFileSync(file), originalFile);
  assert.equal(kavita.written.size, 0);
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

async function undo(
  route: string,
  items: { seriesId: number; review: string | null }[],
  unlock: Record<number, string[]> = {},
  acceptCoverConversion = false
) {
  const done = Promise.withResolvers<void>();
  const stop = jobQueue.onSettled(() => {
    stop();
    done.resolve();
  });
  const response = await api.request(route + "/undo", {
    method: "POST",
    headers: webAppHeaders,
    body: JSON.stringify({
      reviews: items.map(({ seriesId, review }) => ({
        seriesId,
        review,
        unlock: unlock[seriesId] ?? [],
      })),
      acceptCoverConversion,
    }),
  });
  assert.equal(response.status, 202, await response.clone().text());
  const { id } = await readJson(response);
  await done.promise;
  const { job } = await readJson(await api.request("/jobs/" + id));
  assert.equal(job.type, "undo-task");
  return job;
}

test("undo restores the matched title, file and metadata, skips a later edit and leaves a suggestion on the next scan", async () => {
  const { kavitaScanTiming } =
    await import("../src/kavita/libraryOperations.js");
  Object.assign(kavitaScanTiming, { pollMs: 1, graceMs: 2 });
  const { readComicInfo } = await import("../src/lib/cbz.js");
  const { recordLibraryBaseline, libraryBaseline } =
    await import("../src/services/libraryBaselines.js");
  recordLibraryBaseline(1, [70]);
  mkdirSync(path.join(folder, "71"));
  const file = path.join(folder, "71", "1.cbz");
  const xml = "<ComicInfo><Series>Series 71</Series></ComicInfo>";
  writeFileSync(
    file,
    buildZip([
      { name: "ComicInfo.xml", data: Buffer.from(xml) },
      { name: "1.jpg", data: Buffer.from("page") },
    ])
  );
  const { route, kavita } = await match([71, 72]);
  assert.match((await readComicInfo(file))!, /Series 71!/);
  const { items } = await readJson(await api.request(route + "/undo-preview"));
  kavita.state.details[72].metadata = {
    ...kavita.state.details[72].metadata,
    language: "fr",
  };
  kavita.written.clear();
  const job = await undo(route, items);
  assert.equal(job.status, "completed", job.errorMessage);
  assert.equal(job.result.restored, 1, JSON.stringify(job.result));
  assert.equal(job.result.skipped, 1);
  assert.match(JSON.stringify(job.result), /Series 72.*edited/i);
  assert.deepEqual([...kavita.written], [71]);
  assert.partialDeepStrictEqual(kavita.state.details[71], {
    series: { name: "Series 71", nameLocked: false },
    metadata: { summary: "Original 71", summaryLocked: false },
  });
  assert.equal(await readComicInfo(file), xml);
  assert.deepEqual(libraryBaseline(1), new Set([70, 71]));
  const history = await readJson(
    await api.request("/series/71/metadata-history")
  );
  assert.equal(history.items[0].restoredFromOperationId, items[0].operationId);
  assert.equal(history.items[0].jobId, job.id);
  kavita.state.libraries[1].push(70, 73);
  kavita.written.clear();
  await runJob(scanJob("scan-new", { libraryId: 1 }), () => {});
  assert.deepEqual([...kavita.written], [73]);
  await runJob(scanJob("scan-matchable"), () => {});
  const { listMatchSuggestions } =
    await import("../src/services/matchSuggestions.js");
  assert.ok(listMatchSuggestions().some((s) => s.seriesId === 71));
  assert.ok(!listMatchSuggestions().some((s) => s.seriesId === 72));
});

test("unlock only the selected series for this undo, preserve the policy, and skip new protection", async () => {
  const { saveFieldPolicy, getFieldPolicy } =
    await import("../src/services/fieldPolicies.js");
  const { route, kavita } = await match([81, 82, 83]);
  await saveFieldPolicy(81, ["summary", "title"], 0);
  await saveFieldPolicy(82, ["summary"], 0);
  const { items } = await readJson(await api.request(route + "/undo-preview"));
  await saveFieldPolicy(83, ["summary"], 0);
  kavita.written.clear();
  const job = await undo(route, items, { 82: ["summary"] });
  assert.equal(job.result.restored, 2, JSON.stringify(job.result));
  assert.equal(job.result.skipped, 1);
  assert.deepEqual([...kavita.written], [82]);
  assert.partialDeepStrictEqual(kavita.state.details[81].series, {
    nameLocked: true,
  });
  assert.partialDeepStrictEqual(kavita.state.details[82].metadata, {
    summary: "Original 82",
  });
  assert.deepEqual(getFieldPolicy(82).lockedFields, ["summary"]);
});

test("only an approved retained cover returns, and a later cover edit prevents all writes", async () => {
  process.env.HTOSHO_COVER_HISTORY_LIMIT_MIB = "256";
  const { route, image } = await match([84]);
  const saved = await first(route);
  assert.equal(saved.covers.length, 1);
  assert.notDeepEqual(image.current, coverImage());
  const result = await undo(route, [saved], {}, true);
  assert.equal(result.result.restored, 1, JSON.stringify(result.result));
  assert.deepEqual(image.current, coverImage());
  const later = await match([85]);
  const reviewed = await first(later.route);
  later.image.current = coverImage(4, 5, 6);
  later.kavita.written.clear();
  assert.equal(
    (await undo(later.route, [reviewed], {}, true)).result.skipped,
    1
  );
  assert.deepEqual([...later.kavita.written], []);
  assert.deepEqual(later.image.current, coverImage(4, 5, 6));
});

test("a different installation at the same address cannot receive an undo even while server information is cached", async () => {
  const { route, kavita } = await match([86]);
  const reviewed = await first(route);
  kavita.state.installId = "replacement";
  kavita.written.clear();
  const job = await undo(route, [reviewed]);
  assert.equal(job.result.skipped, 1);
  assert.match(job.result.items[0].reason, /installation/i);
  assert.equal(kavita.written.size, 0);
});

test("a failed restore keeps the match out of the baseline and reports the series", async () => {
  const { route, kavita } = await match([87]);
  const reviewed = await first(route);
  kavita.state.refuseWrites = true;
  const job = await undo(route, [reviewed]);
  assert.equal(job.result.failed, 1, JSON.stringify(job.result));
  assert.equal(job.result.items[0].name, "Series 87");
  const { libraryBaseline } =
    await import("../src/services/libraryBaselines.js");
  assert.ok(!libraryBaseline(1)?.has(87));
});

test("cancellation during the first restore finishes it and leaves the rest alone", async () => {
  const { route, kavita } = await match([91, 92]);
  const { items } = await readJson(await api.request(route + "/undo-preview"));
  kavita.written.clear();
  const fetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (String(input).endsWith("/Series/metadata") && init?.method === "POST") {
      const running = jobQueue
        .list()
        .find((j) => j.type === "undo-task" && j.status === "running")!;
      jobQueue.cancel(running.id);
    }
    return response;
  };
  const job = await undo(route, items);
  assert.equal(job.status, "cancelled");
  assert.equal(job.result.restored, 1);
  assert.deepEqual([...kavita.written], [91]);
  assert.partialDeepStrictEqual(kavita.state.details[91].metadata, {
    summary: "Original 91",
  });
});

test("a manual match before the first scan does not make the rest of the library new", async () => {
  setKavitaConnection({ baseUrl: "https://fresh.test", apiKey: "key" }, false);
  const { route, kavita } = await match([93]);
  kavita.state.libraries[1].push(94);
  const job = await undo(route, [await first(route)]);
  assert.equal(job.result.restored, 1);
  const { libraryBaseline } =
    await import("../src/services/libraryBaselines.js");
  assert.deepEqual(libraryBaseline(1), new Set([93, 94]));
  kavita.written.clear();
  await runJob(scanJob("scan-new"), () => {});
  assert.equal(kavita.written.size, 0);
});

test("a replacement server before preview cannot inherit a matching Task", async () => {
  setKavitaConnection(
    { baseUrl: "https://changed.test", apiKey: "key" },
    false
  );
  const { route, kavita } = await match([95]);
  kavita.state.installId = "new-installation";
  assert.match((await first(route)).skipReason, /installation/i);
});

test("an archive-only change is undone even when Kavita refused the rename", async () => {
  setKavitaConnection(
    { baseUrl: "https://partial.test", apiKey: "key" },
    false
  );
  const { readComicInfo } = await import("../src/lib/cbz.js");
  mkdirSync(path.join(folder, "96"));
  const file = path.join(folder, "96", "1.cbz");
  writeFileSync(file, buildZip([{ name: "1.jpg", data: Buffer.from("page") }]));
  const { route, kavita } = await match([96]);
  assert.match((await readComicInfo(file))!, /Series 96!/);
  const item = await first(route);
  assert.equal(item.archiveCount, 1);
  kavita.written.clear();
  const job = await undo(route, [item]);
  assert.equal(job.result.restored, 1, JSON.stringify(job.result));
  assert.equal(await readComicInfo(file), null);
  assert.equal(kavita.written.size, 0);
});

test("changing the series cover after preview skips even a metadata-only match", async () => {
  const { route, kavita } = await match([97]);
  const reviewed = await first(route);
  kavita.state.details[97].series = {
    ...kavita.state.details[97].series,
    coverImage: "edited.png",
  };
  kavita.written.clear();
  const job = await undo(route, [reviewed]);
  assert.equal(job.result.skipped, 1);
  assert.equal(kavita.written.size, 0);
});

test("undo restores the native lock for an unchanged title without archives", async () => {
  const { route, kavita } = await match([98]);
  const item = await first(route);
  assert.partialDeepStrictEqual(kavita.state.details[98].series, {
    nameLocked: true,
  });
  assert.equal(item.archiveCount, 0);
  const job = await undo(route, [item]);
  assert.equal(job.result.restored, 1, JSON.stringify(job.result));
  assert.partialDeepStrictEqual(kavita.state.details[98].series, {
    nameLocked: false,
    name: "Series 98",
  });
  assert.equal(job.result.items[0].archives, 0);
});

test("undo rejects unknown fields in unlock approvals", async () => {
  const { route } = await match([99]);
  const { seriesId, review } = await first(route);
  const response = await api.request(route + "/undo", {
    method: "POST",
    headers: webAppHeaders,
    body: JSON.stringify({
      reviews: [{ seriesId, review, unlock: ["unknown"] }],
      acceptCoverConversion: false,
    }),
  });
  assert.equal(response.status, 400);
});

for (const [seriesId, prior] of [
  [310, "Series 310"],
  [311, "old-entry"],
] as const)
  test(
    "undo restores the exact earlier match after applying over " + prior,
    async () => {
      const { eq } = await import("drizzle-orm");
      const table = schema.seriesMatches;
      const previous = getDb()
        .insert(table)
        .values({
          kavitaSeriesId: seriesId,
          status: "matched",
          providerId: "anilist",
          providerSeriesId: prior,
          confirmed: true,
          matchScore: 0.43,
          metadataJson: JSON.stringify({
            title: "Saved title",
            tags: ["Mystery"],
          }),
          lastSyncedAt: "2026-03-01",
        })
        .returning()
        .get();
      const current = () =>
        getDb()
          .select()
          .from(table)
          .where(eq(table.kavitaSeriesId, seriesId))
          .get();
      const { route } = await match([seriesId], seriesId === 310);
      assert.notDeepEqual(current(), previous);
      const review = await first(route);
      const job = await undo(route, [review]);
      assert.equal(job.result.restored, 1, JSON.stringify(job.result));
      assert.deepEqual(current(), previous);
      assert.match(review.matchAction, /restore.*anilist/i);
      assert.ok(
        !getDb()
          .select()
          .from(schema.syncHistory)
          .where(eq(schema.syncHistory.kavitaSeriesId, seriesId))
          .all()
          .some((entry) => entry.action === "unmatched")
      );
    }
  );

test("a fresh undo ends lock attribution before bulk rematching", async () => {
  const { route, kavita } = await match([312]);
  const result = await undo(route, [await first(route)]);
  assert.equal(result.result.restored, 1);
  const details = kavita.state.details[312];
  details.metadata = {
    ...details.metadata,
    summary: "My edit",
    summaryLocked: true,
  };
  await runJob(scanJob("match-unmatched", { libraryId: 1 }), () => {});
  assert.partialDeepStrictEqual(details.metadata, {
    summary: "My edit",
    summaryLocked: true,
  });
});

test("a later confirmation or score change blocks undo even before preview", async () => {
  const { route } = await match([313]);
  const { eq } = await import("drizzle-orm");
  getDb()
    .update(schema.seriesMatches)
    .set({ confirmed: true, matchScore: 0.87 })
    .where(eq(schema.seriesMatches.kavitaSeriesId, 313))
    .run();
  assert.match((await first(route)).skipReason, /edited since/i);
});

test("unmatching after undo leaves fields written only by the undone replacement alone", async () => {
  getDb()
    .insert(schema.seriesMatches)
    .values({
      kavitaSeriesId: 314,
      status: "matched",
      providerId: "anilist",
      providerSeriesId: "old",
      metadataJson: JSON.stringify({
        providerId: "anilist",
        providerSeriesId: "old",
        title: "Series 314",
        summary: "Original 314",
        genres: [],
        tags: [],
        writers: [],
        artists: [],
      }),
    })
    .run();
  const { route, kavita } = await match([314]);
  const job = await undo(route, [await first(route)]);
  assert.equal(job.result.restored, 1);
  kavita.writes.length = 0;
  const response = await api.request("/series/314/match", {
    method: "DELETE",
    headers: webAppHeaders,
  });
  assert.equal(response.status, 200, await response.text());
  assert.partialDeepStrictEqual(kavita.state.details[314].metadata, {
    summary: "Original 314",
  });
  assert.ok(
    !kavita.writes.some((write) => write.url.endsWith("/Series/metadata"))
  );
});
