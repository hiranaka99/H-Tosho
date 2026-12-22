import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

// Point the DB at a throwaway directory before the db module loads so
// applyToKavita's history writes land in an isolated schema. The dynamic
// imports are deliberate (module-loading boundary): DATA_DIR is a module-level
// const in db/index.js, so static imports would capture the real data dir.
process.env.HTOSHO_DATA_DIR = mkdtempSync(
  path.join(tmpdir(), "htosho-sync-apply-")
);

import type { KavitaClient } from "../src/kavita/client.js";
import type { SeriesMetadata } from "../src/providers/types.js";
const { initDb } = await import("../src/db/index.js");
const { applyToKavita, applyVolumeCovers } =
  await import("../src/services/sync.js");
initDb();

interface CapturedPush {
  patch?: { tags?: string[]; name?: string; summary?: string };
}

/** Stub client exposing only what applyToKavita touches; captures the pushed payload. */
function stubClient(
  existingTags: string[],
  seriesName = "Test Series"
): { client: KavitaClient; captured: CapturedPush } {
  const captured: CapturedPush = {};
  const client = {
    getSeriesMetadata: async () => ({
      tags: existingTags.map((title) => ({ id: 0, title })),
    }),
    getSeriesById: async () => ({ name: seriesName }),
    updateSeriesMetadata: async (
      _seriesId: number,
      patch: { tags?: string[] }
    ) => {
      captured.patch = patch;
    },
  } as unknown as KavitaClient;
  return { client, captured };
}

const metadata: SeriesMetadata = {
  providerId: "mangadex",
  providerSeriesId: "md-1",
  title: "Test Series",
  genres: [],
  tags: ["Found family", "New tag"],
  writers: [],
  artists: [],
};

describe("applyToKavita tag merging", () => {
  it("pushes existing + provider tags with duplicates dropped", async () => {
    const { client, captured } = stubClient(["Found Family", "User tag"]);
    await applyToKavita(client, 1, metadata, {
      cover: null,
      title: "Test Series",
    });

    assert.deepEqual(captured.patch?.tags, [
      "Found Family",
      "User tag",
      "New tag",
    ]);
  });

  it("pushes provider tags as-is when the series has no metadata row yet", async () => {
    const captured: CapturedPush = {};
    const client = {
      getSeriesMetadata: async () => {
        throw new Error("not found");
      },
      updateSeriesMetadata: async (
        _seriesId: number,
        patch: { tags?: string[] }
      ) => {
        captured.patch = patch;
      },
    } as unknown as KavitaClient;

    await applyToKavita(client, 2, metadata, {
      cover: null,
      title: "Test Series",
    });

    assert.deepEqual(captured.patch?.tags, ["Found family", "New tag"]);
  });
});

describe("applyToKavita field exclusions", () => {
  it("drops excluded fields from the pushed payload", async () => {
    const { client, captured } = stubClient([]);
    await applyToKavita(
      client,
      3,
      { ...metadata, summary: "A test." },
      {
        cover: null,
        title: "Test Series",
        excludedFields: ["title", "tags"],
      }
    );

    assert.equal(captured.patch?.name, undefined);
    assert.equal(captured.patch?.tags, undefined);
    assert.equal(captured.patch?.summary, "A test.");
  });
  it("still merges tags when only other fields are excluded", async () => {
    const { client, captured } = stubClient(["Found Family"]);
    await applyToKavita(client, 4, metadata, {
      cover: null,
      title: "Test Series",
      excludedFields: ["title"],
    });

    assert.equal(captured.patch?.name, undefined);
    assert.deepEqual(captured.patch?.tags, ["Found Family", "New tag"]);
  });
});

describe("applyToKavita name verification", () => {
  it("drops name from pushed and warns when Kavita ignored the rename", async () => {
    const { client, captured } = stubClient([], "A Fifth of Romance");
    const result = await applyToKavita(client, 1, metadata, {
      cover: null,
      title: "Test Series",
    });

    // The rename was still sent (recent builds apply it); the report must not claim it landed.
    assert.equal(captured.patch?.name, "Test Series");
    assert.ok(!result.pushed.includes("name"));
    assert.match(result.warnings[0] ?? "", /rename/);
  });

  it("keeps name in pushed when Kavita applied the rename", async () => {
    const { client } = stubClient([], "Test Series");
    const result = await applyToKavita(client, 2, metadata, {
      cover: null,
      title: "Test Series",
    });

    assert.ok(result.pushed.includes("name"));
    assert.deepEqual(result.warnings, []);
  });

  it("does not report a title as updated when verification fails", async () => {
    const { client } = stubClient([]);
    client.getSeriesById = async () => {
      throw new Error("Kavita unavailable");
    };
    const result = await applyToKavita(client, 2, metadata, {
      cover: null,
      title: "Test Series",
    });
    assert.ok(!result.pushed.includes("name"));
    assert.match(
      result.warnings[0],
      /Could not verify the title.*Kavita unavailable/
    );
  });
});

describe("cover locking", () => {
  it("records only the volume IDs whose covers were successfully applied", async () => {
    const client = {
      getVolumes: async () => [
        { id: 71, number: 1 },
        { id: 72, number: 2 },
      ],
      updateVolumeCoverFromUrl: async (id: number) => {
        if (id === 71) throw new Error("Cover unavailable");
      },
      downloadImage: async () => {
        throw new Error("Cover unavailable");
      },
    } as unknown as KavitaClient;
    const result = await applyVolumeCovers(client, 5, [
      { number: 1, url: "https://cdn.example/1.jpg" },
      { number: 2, url: "https://cdn.example/2.jpg" },
    ]);
    assert.equal(result.updated, 1);
    assert.deepEqual(result.volumeIds, [72]);
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0], /vol 1:/);
  });
  it("locks a matched series cover so Kavita scans cannot replace it", async () => {
    let locked: boolean | undefined;
    const client = {
      getSeriesMetadata: async () => ({ tags: [] }),
      getSeriesById: async () => ({ name: "Test Series" }),
      updateSeriesMetadata: async () => undefined,
      updateSeriesCover: async (
        _seriesId: number,
        _image: Buffer,
        lockCover: boolean
      ) => {
        locked = lockCover;
      },
    } as unknown as KavitaClient;

    const result = await applyToKavita(client, 5, metadata, {
      cover: Buffer.from("cover"),
      title: "Test Series",
    });

    assert.equal(result.coverUpdated, true);
    assert.equal(locked, true);
  });

  it("uploads the series cover while volume covers are being updated", async () => {
    // Each upload waits for the other to start; run one after the other they time out.
    const started = (() => {
      const signals = new Map<string, () => void>();
      const waits = new Map<string, Promise<void>>();
      for (const name of ["series", "volume"])
        waits.set(
          name,
          new Promise<void>((resolve) => signals.set(name, resolve))
        );
      return {
        mark: (name: string) => signals.get(name)?.(),
        waitFor: (name: string) =>
          Promise.race([
            waits.get(name),
            new Promise<never>((_, reject) =>
              setTimeout(
                () => reject(new Error(`${name} upload never started`)),
                200
              )
            ),
          ]),
      };
    })();
    const client = {
      getSeriesMetadata: async () => ({ tags: [] }),
      getSeriesById: async () => ({ name: "Test Series" }),
      updateSeriesMetadata: async () => undefined,
      updateSeriesCover: async () => {
        started.mark("series");
        await started.waitFor("volume");
      },
      getVolumes: async () => [{ id: 71, number: 1 }],
      updateVolumeCoverFromUrl: async () => {
        started.mark("volume");
        await started.waitFor("series");
      },
    } as unknown as KavitaClient;

    const result = await applyToKavita(client, 5, metadata, {
      cover: Buffer.from("cover"),
      volumeCovers: [{ number: 1, url: "https://cdn.example/vol-1.jpg" }],
      title: "Test Series",
    });

    assert.deepEqual(result.errors, []);
    assert.equal(result.coverUpdated, true);
    assert.equal(result.volumeCoversUpdated, 1);
    assert.deepEqual(result.pushed.slice(-2), ["cover", "volumeCovers:1"]);
  });

  it("locks matched volume covers so later chapter additions cannot replace them", async () => {
    const locks: boolean[] = [];
    const client = {
      getVolumes: async () => [{ id: 71, number: 1 }],
      updateVolumeCoverFromUrl: async (
        _volumeId: number,
        _url: string,
        lockCover: boolean
      ) => {
        locks.push(lockCover);
      },
    } as unknown as KavitaClient;

    const result = await applyVolumeCovers(client, 5, [
      { number: 1, url: "https://cdn.example/vol-1.jpg" },
    ]);

    assert.deepEqual(result, {
      updated: 1,
      kept: 0,
      errors: [],
      volumeIds: [71],
    });
    assert.deepEqual(locks, [true]);
  });
});
