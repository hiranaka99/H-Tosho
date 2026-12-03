import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { reviewVolumeCovers } from "../src/contracts/volumeCovers.js";
import { diffMatchedMetadata } from "../src/contracts/matchUpdates.js";
import type { SeriesMetadata } from "../src/providers/types.js";

const cover = (number: number, url = `https://cdn.test/v${number}.jpg`) => ({
  number,
  url,
});

describe("reviewVolumeCovers", () => {
  it("names the exact volumes a provider update replaced or added", () => {
    const applied = [cover(1), cover(2), cover(3)];
    const proposed = [
      cover(3, "https://cdn.test/v3-new.jpg"),
      cover(1),
      cover(2, "https://cdn.test/v2-new.jpg"),
      cover(4),
    ];
    const entries = reviewVolumeCovers(proposed, {
      volumes: [
        { id: 11, number: 1 },
        { id: 12, number: 2 },
        { id: 13, number: 3 },
      ],
      applied,
    });
    assert.deepEqual(entries, [
      {
        number: 1,
        proposedUrl: "https://cdn.test/v1.jpg",
        change: "same",
        volumeId: 11,
      },
      {
        number: 2,
        proposedUrl: "https://cdn.test/v2-new.jpg",
        change: "updated",
        volumeId: 12,
      },
      {
        number: 3,
        proposedUrl: "https://cdn.test/v3-new.jpg",
        change: "updated",
        volumeId: 13,
      },
      // Kavita has no volume 4, so Apply has nowhere to write it.
      {
        number: 4,
        proposedUrl: "https://cdn.test/v4.jpg",
        change: "new",
        volumeId: null,
      },
    ]);
  });

  it("agrees with the provider-update summary on which covers changed", () => {
    const base: SeriesMetadata = {
      providerId: "mangadex",
      providerSeriesId: "abc",
      title: "Example",
      genres: [],
      tags: [],
      writers: [],
      artists: [],
    };
    const applied = [cover(1), cover(2), cover(3), cover(4)];
    const latest = [
      cover(1, "https://cdn.test/a.jpg"),
      cover(2, "https://cdn.test/b.jpg"),
      cover(3, "https://cdn.test/c.jpg"),
      cover(4),
    ];
    const [change] = diffMatchedMetadata(
      { ...base, volumeCovers: applied },
      { ...base, volumeCovers: latest }
    );
    assert.equal(change?.summary, "3 updated volume covers");
    const updated = reviewVolumeCovers(latest, { volumes: [], applied }).filter(
      (entry) => entry.change === "updated"
    );
    assert.deepEqual(
      updated.map((entry) => entry.number),
      [1, 2, 3]
    );
  });

  it("compares nothing when this candidate was never applied", () => {
    const entries = reviewVolumeCovers([cover(1)], {
      volumes: [{ id: 5, number: null }],
      applied: null,
    });
    assert.deepEqual(entries, [
      {
        number: 1,
        proposedUrl: "https://cdn.test/v1.jpg",
        change: null,
        volumeId: null,
      },
    ]);
  });
});
