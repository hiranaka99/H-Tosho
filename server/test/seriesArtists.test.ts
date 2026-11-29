import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { eq } from "drizzle-orm";
import type { MetadataSource } from "../src/services/seriesArtists.js";

process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-series-artists-")
);
const { kavitaSeriesSearchMetadata, invalidateSeriesArtists } =
  await import("../src/services/seriesArtists.js");
const { closeDb, getDb, pruneDatabase, schema } =
  await import("../src/db/index.js");
const { getKavitaConnection, setKavitaConnection } =
  await import("../src/services/settings.js");

type SearchMetadataModule = typeof import("../src/services/seriesArtists.js");
let restarts = 0;
/**
 * Simulate a process restart against the same data directory: re-saving the
 * unchanged connection drops every in-memory metadata cache (including the one
 * shared with recommendation signals), the database is reopened, and a fresh
 * copy of the module is imported with empty memory.
 */
async function restart(): Promise<SearchMetadataModule> {
  setKavitaConnection(getKavitaConnection());
  closeDb();
  return (await import(
    `../src/services/seriesArtists.js?restart=${++restarts}`
  )) as SearchMetadataModule;
}

/** Wait for background refreshes started by a read to finish and save. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++)
    await new Promise((resolve) => setImmediate(resolve));
}

/** The artist names from each series' cached search metadata. */
async function artistsFor(
  source: Parameters<typeof kavitaSeriesSearchMetadata>[0],
  ids: number[]
): Promise<Map<number, string[]>> {
  const metadata = await kavitaSeriesSearchMetadata(source, ids);
  return new Map([...metadata].map(([id, item]) => [id, item.artists]));
}

type Person = { name: string | null };
type Meta = {
  pencillers?: Person[] | null;
  inkers?: Person[] | null;
  writers?: Person[] | null;
  tags?: { id: number; title: string | null }[] | null;
};

type SourceMetadata = Awaited<ReturnType<MetadataSource["getSeriesMetadata"]>>;

/** Stub MetadataSource with a per-id response table and a fetch log. */
function makeSource() {
  const calls: number[] = [];
  const byId = new Map<number, Meta | Error>();
  return {
    calls,
    set(id: number, meta: Meta): void {
      byId.set(id, meta);
    },
    fail404(id: number): void {
      byId.set(
        id,
        new Error(
          "probe failed at /Series/metadata: HTTP 404. Check that the series exists"
        )
      );
    },
    failTransient(id: number): void {
      byId.set(id, new Error("fetch failed"));
    },
    source: {
      async getSeriesMetadata(id: number): Promise<SourceMetadata> {
        calls.push(id);
        const v = byId.get(id);
        if (!v) throw new Error(`unexpected fetch for ${id}`);
        if (v instanceof Error) throw v;
        // Stubs mirror what Kavita can really send: omitted fields and people without ids.
        return v as SourceMetadata;
      },
    },
  };
}

/** Overwrite a saved row with JSON another version or a damaged file could leave. */
function corruptSavedRow(
  seriesId: number,
  artistsJson: string,
  tagsJson: string | null
): void {
  getDb()
    .update(schema.seriesSearchMetadata)
    .set({ artistsJson, tagsJson })
    .where(eq(schema.seriesSearchMetadata.seriesId, seriesId))
    .run();
}

describe("kavitaSeriesSearchMetadata", () => {
  it("merges pencillers, inkers and writers in priority order, deduped case-insensitively", async () => {
    const s = makeSource();
    s.set(101, {
      pencillers: [{ name: "Alpha" }],
      inkers: [{ name: "Beta" }],
      writers: [{ name: "alpha" }, { name: "Gamma" }],
    });
    const out = await artistsFor(s.source, [101]);
    assert.deepEqual(out.get(101), ["Alpha", "Beta", "Gamma"]);
  });

  it("serves fresh results from the cache without re-fetching", async () => {
    const s = makeSource();
    s.set(102, { writers: [{ name: "Circle A" }] });
    const first = await artistsFor(s.source, [102]);
    assert.deepEqual(first.get(102), ["Circle A"]);
    const second = await artistsFor(s.source, [102]);
    assert.deepEqual(second.get(102), ["Circle A"]);
    assert.deepEqual(s.calls, [102], "second call must not fetch again");
  });

  it("caches 404s as empty so series without a metadata row are fetched once", async () => {
    const s = makeSource();
    s.fail404(103);
    const first = await artistsFor(s.source, [103]);
    assert.deepEqual(first.get(103), []);
    const second = await artistsFor(s.source, [103]);
    assert.deepEqual(second.get(103), []);
    assert.deepEqual(s.calls, [103], "404 must not be re-fetched");
  });

  it("does not cache transient failures and retries on the next call", async () => {
    const s = makeSource();
    s.failTransient(104);
    const first = await artistsFor(s.source, [104]);
    assert.deepEqual(first.get(104), []);
    s.set(104, { writers: [{ name: "Recovered" }] });
    const second = await artistsFor(s.source, [104]);
    assert.deepEqual(second.get(104), ["Recovered"]);
    assert.deepEqual(s.calls, [104, 104], "transient failure must be retried");
  });

  it("invalidateSeriesArtists forces a re-fetch", async () => {
    const s = makeSource();
    s.set(105, { writers: [{ name: "Old" }] });
    await artistsFor(s.source, [105]);
    s.set(105, { writers: [{ name: "New" }] });
    invalidateSeriesArtists(105);
    const out = await artistsFor(s.source, [105]);
    assert.deepEqual(out.get(105), ["New"]);
    assert.equal(s.calls.length, 2);
  });

  it("returns an empty map for no ids", async () => {
    const s = makeSource();
    const out = await artistsFor(s.source, []);
    assert.equal(out.size, 0);
    assert.deepEqual(s.calls, []);
  });

  it("extracts tags and artists from one metadata request and shares the cache", async () => {
    const s = makeSource();
    s.set(106, {
      writers: [{ name: "Artist" }],
      tags: [
        { id: 1, title: " Romance " },
        { id: 2, title: "romance" },
        { id: 3, title: null },
        { id: 4, title: "Slice of Life" },
      ],
    });
    const rows = await kavitaSeriesSearchMetadata(s.source, [106, 106]);
    assert.deepEqual(rows.get(106), {
      artists: ["Artist"],
      tags: ["Romance", "Slice of Life"],
    });
    assert.deepEqual((await artistsFor(s.source, [106])).get(106), ["Artist"]);
    assert.deepEqual(s.calls, [106]);
  });

  it("distinguishes no saved tags from unavailable metadata and retries temporary failures", async () => {
    const s = makeSource();
    s.set(107, { tags: [] });
    s.failTransient(108);
    const rows = await kavitaSeriesSearchMetadata(s.source, [107, 108]);
    assert.deepEqual(rows.get(107)?.tags, []);
    assert.equal(rows.get(108)?.tags, null);
    s.set(108, { tags: [{ id: 1, title: "Recovered" }] });
    assert.deepEqual(
      (await kavitaSeriesSearchMetadata(s.source, [108])).get(108)?.tags,
      ["Recovered"]
    );
  });

  it("invalidating synced metadata refreshes saved tags as well as artists", async () => {
    const s = makeSource();
    s.set(109, { tags: [{ id: 1, title: "Old" }] });
    await kavitaSeriesSearchMetadata(s.source, [109]);
    s.set(109, { tags: [{ id: 2, title: "New" }] });
    invalidateSeriesArtists(109);
    assert.deepEqual(
      (await kavitaSeriesSearchMetadata(s.source, [109])).get(109)?.tags,
      ["New"]
    );
  });
  it("serves expired entries immediately and refreshes them once in the background", async () => {
    const s = makeSource();
    s.set(110, { writers: [{ name: "Before" }] });
    await artistsFor(s.source, [110]);
    const realNow = Date.now;
    Date.now = () => realNow() + 59 * 60 * 1000;
    try {
      await artistsFor(s.source, [110]);
      assert.deepEqual(s.calls, [110], "fresh for an hour");
      Date.now = () => realNow() + 61 * 60 * 1000;
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const slow = {
        async getSeriesMetadata(id: number) {
          await gate;
          return s.source.getSeriesMetadata(id);
        },
      };
      s.set(110, { writers: [{ name: "After" }] });
      assert.deepEqual(
        (await artistsFor(slow, [110])).get(110),
        ["Before"],
        "an expired entry must not block the response"
      );
      assert.deepEqual(
        (await artistsFor(slow, [110])).get(110),
        ["Before"],
        "a refresh already in flight is not started again"
      );
      release();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual((await artistsFor(s.source, [110])).get(110), ["After"]);
      assert.deepEqual(
        s.calls,
        [110, 110],
        "one initial read and one background refresh"
      );
    } finally {
      Date.now = realNow;
    }
  });

  it("does not cache a read that raced an invalidation", async () => {
    const s = makeSource();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    s.set(111, { writers: [{ name: "Old" }] });
    const slow = {
      async getSeriesMetadata(id: number) {
        const meta = await s.source.getSeriesMetadata(id);
        await gate;
        return meta;
      },
    };
    const pending = artistsFor(slow, [111]);
    await new Promise((resolve) => setImmediate(resolve));
    invalidateSeriesArtists(111);
    s.set(111, { writers: [{ name: "New" }] });
    release();
    await pending;
    assert.deepEqual((await artistsFor(s.source, [111])).get(111), ["New"]);
  });
});

describe("saved series search metadata", () => {
  it("answers saved series after a restart without Kavita requests", async () => {
    const s = makeSource();
    s.set(201, {
      writers: [{ name: "Saved Artist" }],
      tags: [{ id: 1, title: "Saved Tag" }],
    });
    s.set(202, { tags: [] });
    await kavitaSeriesSearchMetadata(s.source, [201, 202]);
    const restarted = await restart();
    const rows = await restarted.kavitaSeriesSearchMetadata(
      s.source,
      [201, 202]
    );
    assert.deepEqual(rows.get(201), {
      artists: ["Saved Artist"],
      tags: ["Saved Tag"],
    });
    assert.deepEqual(rows.get(202), { artists: [], tags: [] });
    await settle();
    assert.deepEqual(s.calls, [201, 202], "no requests after the restart");
  });

  it("invalidating a series sends its next read to Kavita, also after a restart", async () => {
    const s = makeSource();
    s.set(203, { writers: [{ name: "Before Sync" }] });
    await kavitaSeriesSearchMetadata(s.source, [203]);
    invalidateSeriesArtists(203);
    s.set(203, { writers: [{ name: "After Sync" }] });
    const restarted = await restart();
    assert.deepEqual(
      (await restarted.kavitaSeriesSearchMetadata(s.source, [203])).get(203)
        ?.artists,
      ["After Sync"]
    );
    assert.deepEqual(s.calls, [203, 203]);
  });

  it("returns saved rows older than an hour at once and refreshes them once in the background", async () => {
    const s = makeSource();
    s.set(204, { writers: [{ name: "Saved" }] });
    await kavitaSeriesSearchMetadata(s.source, [204]);
    const realNow = Date.now;
    Date.now = () => realNow() + 61 * 60 * 1000;
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let started = 0;
      const slow = {
        async getSeriesMetadata(id: number) {
          started++;
          await gate;
          return s.source.getSeriesMetadata(id);
        },
      };
      s.set(204, { writers: [{ name: "Refreshed" }] });
      const restarted = await restart();
      const read = async () =>
        (await restarted.kavitaSeriesSearchMetadata(slow, [204])).get(204)
          ?.artists;
      assert.deepEqual(await read(), ["Saved"], "not blocked on Kavita");
      assert.equal(started, 1, "the first read starts the refresh");
      assert.deepEqual(await read(), ["Saved"]);
      assert.equal(started, 1, "refresh not started twice");
      release();
      await settle();
      assert.deepEqual(await read(), ["Refreshed"]);
      assert.deepEqual(s.calls, [204, 204], "one background refresh");
      const again = await restart();
      assert.deepEqual(
        (await again.kavitaSeriesSearchMetadata(s.source, [204])).get(204)
          ?.artists,
        ["Refreshed"],
        "the refresh is saved"
      );
      assert.deepEqual(s.calls, [204, 204]);
    } finally {
      Date.now = realNow;
    }
  });

  it("keeps each Kavita connection's saved rows to itself", async () => {
    const original = getKavitaConnection();
    try {
      setKavitaConnection({ baseUrl: "https://kavita-a.test", apiKey: "a" });
      const a = makeSource();
      a.set(205, { writers: [{ name: "Server A" }] });
      await kavitaSeriesSearchMetadata(a.source, [205]);

      setKavitaConnection({ baseUrl: "https://kavita-b.test", apiKey: "b" });
      const b = makeSource();
      b.set(205, { writers: [{ name: "Server B" }] });
      const restartedOnB = await restart();
      assert.deepEqual(
        (await restartedOnB.kavitaSeriesSearchMetadata(b.source, [205])).get(
          205
        )?.artists,
        ["Server B"]
      );
      assert.deepEqual(b.calls, [205], "server B reads its own metadata");

      setKavitaConnection({ baseUrl: "https://kavita-a.test", apiKey: "a" });
      const restartedOnA = await restart();
      assert.deepEqual(
        (await restartedOnA.kavitaSeriesSearchMetadata(a.source, [205])).get(
          205
        )?.artists,
        ["Server A"]
      );
      assert.deepEqual(a.calls, [205], "server A's row is still saved");
    } finally {
      setKavitaConnection(original);
    }
  });

  it("does not save reads that started before a connection change", async () => {
    const original = getKavitaConnection();
    try {
      setKavitaConnection({ baseUrl: "https://kavita-c.test", apiKey: "c" });
      const s = makeSource();
      s.set(206, { writers: [{ name: "Old Server" }] });
      s.set(207, { writers: [{ name: "Old Server" }] });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      // 206 answers at once; 207 is still pending when the connection changes.
      const slow = {
        async getSeriesMetadata(id: number) {
          const meta = await s.source.getSeriesMetadata(id);
          if (id === 207) await gate;
          return meta;
        },
      };
      const pending = kavitaSeriesSearchMetadata(slow, [206, 207]);
      await settle();
      setKavitaConnection({ baseUrl: "https://kavita-d.test", apiKey: "d" });
      release();
      await pending;
      setKavitaConnection({ baseUrl: "https://kavita-c.test", apiKey: "c" });
      s.set(206, { writers: [{ name: "Reread" }] });
      s.set(207, { writers: [{ name: "Reread" }] });
      const restarted = await restart();
      const rows = await restarted.kavitaSeriesSearchMetadata(
        s.source,
        [206, 207]
      );
      assert.deepEqual(rows.get(206)?.artists, ["Reread"]);
      assert.deepEqual(rows.get(207)?.artists, ["Reread"]);
      assert.deepEqual(s.calls, [206, 207, 206, 207]);
    } finally {
      setKavitaConnection(original);
    }
  });

  it("does not save a series invalidated while the rest of its library load was pending", async () => {
    const s = makeSource();
    s.set(208, { writers: [{ name: "Before Sync" }] });
    s.set(209, { writers: [{ name: "Other" }] });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = {
      async getSeriesMetadata(id: number) {
        const meta = await s.source.getSeriesMetadata(id);
        if (id === 209) await gate;
        return meta;
      },
    };
    const pending = kavitaSeriesSearchMetadata(slow, [208, 209]);
    await settle();
    invalidateSeriesArtists(208);
    release();
    await pending;
    s.set(208, { writers: [{ name: "After Sync" }] });
    const restarted = await restart();
    const rows = await restarted.kavitaSeriesSearchMetadata(
      s.source,
      [208, 209]
    );
    assert.deepEqual(rows.get(208)?.artists, ["After Sync"]);
    assert.deepEqual(rows.get(209)?.artists, ["Other"], "the rest is saved");
    assert.deepEqual(s.calls, [208, 209, 208]);
  });

  it("saves a 404 as empty tags but never a transient failure", async () => {
    const s = makeSource();
    s.failTransient(210);
    s.fail404(211);
    const first = await kavitaSeriesSearchMetadata(s.source, [210, 211]);
    assert.deepEqual(first.get(210), { artists: [], tags: null });
    assert.deepEqual(first.get(211), { artists: [], tags: [] });
    s.set(210, { tags: [{ id: 1, title: "Recovered" }] });
    const restarted = await restart();
    const rows = await restarted.kavitaSeriesSearchMetadata(
      s.source,
      [210, 211]
    );
    assert.deepEqual(rows.get(210), { artists: [], tags: ["Recovered"] });
    assert.deepEqual(rows.get(211), { artists: [], tags: [] });
    assert.deepEqual(s.calls, [210, 211, 210], "only the failure is retried");
  });

  it("the maintenance sweep deletes rows not read from Kavita for 30 days", async () => {
    const s = makeSource();
    s.set(212, { writers: [{ name: "Long Ago" }] });
    s.set(213, { writers: [{ name: "Recent" }] });
    const realNow = Date.now;
    Date.now = () => realNow() - 31 * 24 * 60 * 60 * 1000;
    try {
      await kavitaSeriesSearchMetadata(s.source, [212]);
    } finally {
      Date.now = realNow;
    }
    Date.now = () => realNow() - 29 * 24 * 60 * 60 * 1000;
    try {
      await kavitaSeriesSearchMetadata(s.source, [213]);
    } finally {
      Date.now = realNow;
    }
    pruneDatabase();
    s.set(212, { writers: [{ name: "Reread" }] });
    s.set(213, { writers: [{ name: "Changed" }] });
    const restarted = await restart();
    const rows = await restarted.kavitaSeriesSearchMetadata(
      s.source,
      [212, 213]
    );
    assert.deepEqual(
      rows.get(212)?.artists,
      ["Reread"],
      "a pruned row is read from Kavita before responding"
    );
    assert.deepEqual(
      rows.get(213)?.artists,
      ["Recent"],
      "a younger row is still served from the database"
    );
  });

  it("a saved row with malformed artists or tags is read from Kavita again", async () => {
    const s = makeSource();
    const ids = [216, 217, 218, 219];
    for (const id of ids)
      s.set(id, {
        writers: [{ name: `Saved ${id}` }],
        tags: [{ id: 1, title: `Tag ${id}` }],
      });
    await kavitaSeriesSearchMetadata(s.source, ids);
    corruptSavedRow(216, '{"name":"Not A List"}', "[]");
    corruptSavedRow(217, '["Fine"]', "[1, 2]");
    corruptSavedRow(218, "null", null);
    for (const id of ids)
      s.set(id, {
        writers: [{ name: `Reread ${id}` }],
        tags: [{ id: 1, title: `Fresh ${id}` }],
      });
    const restarted = await restart();
    const rows = await restarted.kavitaSeriesSearchMetadata(s.source, ids);
    for (const id of [216, 217, 218])
      assert.deepEqual(rows.get(id), {
        artists: [`Reread ${id}`],
        tags: [`Fresh ${id}`],
      });
    assert.deepEqual(
      rows.get(219),
      { artists: ["Saved 219"], tags: ["Tag 219"] },
      "a well-formed row is still served from the database"
    );
    assert.deepEqual(s.calls, [...ids, 216, 217, 218]);
  });

  it("never-seen series are read from Kavita before the response, next to saved ones", async () => {
    const s = makeSource();
    s.set(214, { writers: [{ name: "Saved" }] });
    await kavitaSeriesSearchMetadata(s.source, [214]);
    s.set(215, { writers: [{ name: "New Series" }] });
    const restarted = await restart();
    const rows = await restarted.kavitaSeriesSearchMetadata(
      s.source,
      [214, 215]
    );
    assert.deepEqual(rows.get(214)?.artists, ["Saved"]);
    assert.deepEqual(rows.get(215)?.artists, ["New Series"]);
    assert.deepEqual(s.calls, [214, 215]);
  });

  it("an upgraded database gains the table through a new numbered migration", async () => {
    const { default: Database } = await import("better-sqlite3");
    const { migrateSchema } = await import("../src/db/migrations.js");
    const sqlite = new Database(":memory:");
    try {
      migrateSchema(sqlite);
      const tableExists = () =>
        Boolean(
          sqlite
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='table' AND name='series_search_metadata'"
            )
            .get()
        );
      assert.ok(tableExists(), "bootstrap creates the table");
      const latest = () =>
        (
          sqlite
            .prepare("SELECT max(version) AS v FROM schema_migrations")
            .get() as { v: number }
        ).v;
      const bootstrapped = latest();
      // Rewind to the last release before saved series search metadata.
      sqlite.exec(
        "DROP TABLE series_search_metadata; DELETE FROM schema_migrations WHERE version > 20"
      );
      migrateSchema(sqlite);
      assert.ok(tableExists(), "the upgrade adds the table");
      assert.ok(latest() > 20, "the upgrade is stamped with a new version");
      assert.equal(latest(), bootstrapped);
      for (const name of [
        "idx_series_search_metadata_series",
        "idx_series_search_metadata_read_at",
      ])
        assert.ok(
          sqlite
            .prepare(
              "SELECT name FROM sqlite_master WHERE type='index' AND name=?"
            )
            .get(name),
          name
        );
      sqlite
        .prepare(
          "INSERT INTO series_search_metadata (connection_key, series_id, artists_json, tags_json, read_at) VALUES ('k', 1, '[]', NULL, 0)"
        )
        .run();
      migrateSchema(sqlite);
      assert.equal(
        (
          sqlite
            .prepare("SELECT count(*) AS n FROM series_search_metadata")
            .get() as { n: number }
        ).n,
        1,
        "repeat migration keeps saved rows"
      );
    } finally {
      sqlite.close();
    }
  });
});
