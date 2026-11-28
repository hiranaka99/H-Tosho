/**
 * Doujin Provider capabilities, observed through the HTTP routes: watching is
 * offered only where the descriptor declares `watch`.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, test } from "node:test";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-capabilities-")
);
const { initDb, getDb, schema } = await import("../src/db/index.js");
const { saveEhentaiAccount, getAccountRevision } =
  await import("../src/services/ehentaiAccount.js");
const { api } = await import("../src/routes/api.js");
initDb();

const post = (route: string, body: unknown) =>
  api.request(route, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

let galleryId = 0;
function downloaded(source: "hitomi" | "nhentai" | "ehentai", artist: string) {
  const id = String(++galleryId);
  getDb()
    .insert(schema.galleryTags)
    .values({
      source,
      galleryId: id,
      title: `Gallery ${id}`,
      artistsJson: JSON.stringify([artist]),
      fetchedAt: `2026-11-${String(galleryId).padStart(2, "0")}T00:00:00Z`,
    })
    .run();
  getDb().insert(schema.ownedGalleries).values({ source, galleryId: id }).run();
}

// A saved E-Hentai account used to unlock E-Hentai follows; it no longer does.
saveEhentaiAccount({
  session: { ipb_member_id: "12345", ipb_pass_hash: "abcdef" },
  expectedRevision: getAccountRevision(),
});

beforeEach(() => {
  for (const table of [
    schema.galleryTags,
    schema.ownedGalleries,
    schema.watchedSearches,
    schema.watchedSearchSeen,
  ])
    getDb().delete(table).run();
  galleryId = 0;
});

test("creating a watch is refused for E-Hentai and works for Hitomi and nHentai", async () => {
  const refused = await post("/watched-searches", {
    source: "ehentai",
    query: 'artist:"someone$"',
  });
  assert.equal(refused.status, 400);
  assert.match((await refused.json()).error, /E-Hentai/);
  for (const source of ["hitomi", "nhentai"]) {
    const created = await post("/watched-searches", {
      source,
      query: "artist:someone",
    });
    assert.equal(created.status, 201, source);
    assert.equal((await created.json()).source, source);
  }
  assert.deepEqual(
    getDb()
      .select({ source: schema.watchedSearches.source })
      .from(schema.watchedSearches)
      .all()
      .map((row) => row.source)
      .toSorted(),
    ["hitomi", "nhentai"]
  );
});

test("Suggested Follows neither offers nor accepts E-Hentai artists", async () => {
  downloaded("ehentai", "Only On Ehentai");
  downloaded("ehentai", "Only On Ehentai");
  downloaded("ehentai", "Mostly Ehentai");
  downloaded("ehentai", "Mostly Ehentai");
  downloaded("nhentai", "Mostly Ehentai");
  const response = await api.request("/watched-searches/suggestions");
  assert.equal(response.status, 200);
  const items = (await response.json()).items as Array<{
    artist: string;
    source: string;
    query: string;
  }>;
  assert.deepEqual(
    items
      .map((item) => [item.artist, item.source])
      .toSorted(([a], [b]) => a!.localeCompare(b!)),
    [
      ["Mostly Ehentai", "nhentai"],
      // An artist seen only on E-Hentai is offered on a watchable provider.
      ["Only On Ehentai", "hitomi"],
    ]
  );

  const refused = await post("/watched-searches/suggestions/follow", {
    artist: "Only On Ehentai",
    source: "ehentai",
  });
  assert.equal(refused.status, 400);
  assert.equal(getDb().select().from(schema.watchedSearches).all().length, 0);
  const followed = await post("/watched-searches/suggestions/follow", {
    artist: "Mostly Ehentai",
    source: "nhentai",
  });
  assert.equal(followed.status, 201);
});

test("the Following feed filter and review accept only watchable providers", async () => {
  for (const source of ["hitomi", "nhentai"]) {
    const feed = await api.request(`/watched-searches/feed?source=${source}`);
    assert.equal(feed.status, 200, source);
  }
  const feed = await api.request("/watched-searches/feed?source=ehentai");
  assert.equal(feed.status, 400);
  const review = await post("/watched-searches/review", {
    items: [{ source: "ehentai", galleryId: "1234567-0123456789" }],
    reviewed: true,
  });
  assert.equal(review.status, 400);
});
