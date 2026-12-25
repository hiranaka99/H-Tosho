import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { KavitaPublicationStatus } from "../src/kavita/types.js";
import type { SeriesMetadata } from "../src/providers/types.js";
import { mergeTagLists } from "../src/contracts/metadata.js";
import { buildSeriesPayload } from "../src/services/sync.js";
import { matchVolumeCovers } from "../src/contracts/volumeCovers.js";

describe("Kavita metadata mapping", () => {
  it("maps provider metadata onto Kavita v0.9 fields and enums", () => {
    const metadata: SeriesMetadata = {
      providerId: "anilist",
      providerSeriesId: "123",
      title: "Example",
      releaseDate: "2024-05-10",
      summary: "Summary",
      genres: ["Action"],
      tags: ["Found family"],
      writers: ["Writer"],
      artists: ["Artist"],
      language: "ja",
      status: "COMPLETED",
      url: "https://provider.example/series/123",
    };

    assert.deepEqual(buildSeriesPayload(metadata), {
      name: "Example",
      summary: "Summary",
      genres: ["Action"],
      tags: ["Found family"],
      writers: ["Writer"],
      artists: ["Artist"],
      releaseYear: 2024,
      language: "ja",
      publicationStatus: KavitaPublicationStatus.Completed,
      webLinks: "https://provider.example/series/123",
    });
  });

  it("does not send unknown or invalid enum values to Kavita", () => {
    const metadata: SeriesMetadata = {
      providerId: "anilist",
      providerSeriesId: "123",
      title: "Example",
      genres: [],
      tags: [],
      writers: [],
      artists: [],
      status: "UNKNOWN",
    };

    const payload = buildSeriesPayload(metadata);
    assert.equal(payload.publicationStatus, undefined);
  });
});

describe("matchVolumeCovers", () => {
  it("pairs provider covers with Kavita volumes by volume number", () => {
    const volumes = [
      { id: 10, number: 1.5 },
      { id: 11, number: 1 },
      { id: 12, number: 2 },
      { id: 13 },
    ];
    const covers = [
      { number: 2, url: "https://cdn.example/vol2.jpg" },
      { number: 1, url: "https://cdn.example/vol1.jpg" },
      { number: 9, url: "https://cdn.example/vol9.jpg" },
    ];

    assert.deepEqual(matchVolumeCovers(volumes, covers), [
      { volumeId: 12, number: 2, url: "https://cdn.example/vol2.jpg" },
      { volumeId: 11, number: 1, url: "https://cdn.example/vol1.jpg" },
    ]);
  });

  it("assigns each Kavita volume at most one cover", () => {
    const volumes = [{ id: 31, number: 1 }];
    const covers = [
      { number: 1, url: "https://cdn.example/vol1-en.jpg" },
      { number: 1, url: "https://cdn.example/vol1-ja.jpg" },
    ];
    assert.deepEqual(matchVolumeCovers(volumes, covers), [
      { volumeId: 31, number: 1, url: "https://cdn.example/vol1-en.jpg" },
    ]);
  });
});

describe("mergeTagLists", () => {
  it("drops duplicates case-insensitively, keeping the existing spelling", () => {
    assert.deepEqual(
      mergeTagLists(["Found Family", "Solo"], ["found family", "solo", "New"]),
      ["Found Family", "Solo", "New"]
    );
  });

  it("dedupes within the incoming list and drops blank entries", () => {
    assert.deepEqual(mergeTagLists([], ["  ", "", "Tag", "tag"]), ["Tag"]);
  });
});
