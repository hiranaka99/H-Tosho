import assert from "node:assert/strict";
import { mock, test } from "node:test";
import {
  ACCEPTED_ENQUEUE_TTL_MS,
  createGalleryPhaseStore,
} from "../src/lib/galleryPhaseStore.js";
import type { DownloadTask } from "../src/lib/api/downloads.js";

const download = (
  id: number,
  galleryId: string,
  phase: DownloadTask["state"]["type"] = "queued"
) =>
  ({
    id,
    source: "hitomi",
    galleryId,
    state: { type: phase },
  }) as DownloadTask;

test("an accepted download shows Queued until the list reports it, then follows its Download Phase", () => {
  const store = createGalleryPhaseStore();
  store.markQueued("hitomi:1", 5);
  store.sync([]);
  assert.equal(
    store.get("hitomi:1"),
    "queued",
    "no flicker before it is listed"
  );
  store.sync([download(5, "1", "downloading")]);
  assert.equal(store.get("hitomi:1"), "downloading");
  store.sync([download(5, "1", "completed")]);
  assert.equal(store.get("hitomi:1"), undefined);
});

test("an accepted download that is gone before it was ever listed stops showing Queued once a newer download is listed", () => {
  const store = createGalleryPhaseStore();
  let notified = 0;
  store.subscribe("hitomi:1", () => notified++);
  store.markQueued("hitomi:1", 5);
  notified = 0;
  // Listed downloads are created in id order, so a newer one means this one
  // was removed (or settled out of the list) before the list was read.
  store.sync([download(6, "2")]);
  assert.equal(store.get("hitomi:1"), undefined);
  assert.equal(notified, 1);
});

test("an accepted download that is never listed stops showing Queued after a while", () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const store = createGalleryPhaseStore();
    let notified = 0;
    store.subscribe("hitomi:1", () => notified++);
    store.markQueued("hitomi:1", 5);
    store.sync([download(4, "3", "downloading")]);
    notified = 0;
    mock.timers.tick(ACCEPTED_ENQUEUE_TTL_MS - 1);
    assert.equal(store.get("hitomi:1"), "queued");
    mock.timers.tick(1);
    assert.equal(store.get("hitomi:1"), undefined);
    assert.equal(
      store.get("hitomi:3"),
      "downloading",
      "other galleries keep theirs"
    );
    assert.equal(notified, 1);
  } finally {
    mock.timers.reset();
  }
});
