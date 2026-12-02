import assert from "node:assert/strict";
import { test } from "node:test";
import {
  activitySeriesId,
  formatFollowingMeta,
  friendlyActivityError,
} from "../src/pages/home/helpers.js";

test("friendlyActivityError translates technical sync failures into plain language", () => {
  assert.equal(
    friendlyActivityError(
      "Kavita returned HTTP 502 while applying ComicInfo metadata"
    ),
    "Kavita didn't respond while saving metadata."
  );
  assert.equal(
    friendlyActivityError("401 Unauthorized: invalid API key"),
    "Kavita rejected the saved Auth Key."
  );
  assert.equal(
    friendlyActivityError("Series 42 not found (404)"),
    "Kavita could not find this series."
  );
  assert.equal(
    friendlyActivityError("EACCES writing ComicInfo.xml in archive"),
    "Could not update the archive metadata on disk."
  );
  assert.equal(friendlyActivityError(null), "Metadata sync did not finish.");
  assert.equal(
    friendlyActivityError("Unexpected provider limit reached...  "),
    "Unexpected provider limit reached."
  );
});

test("friendlyActivityError reads the HTTP status, not series or volume IDs that look like one", () => {
  // Kavita client errors name the series in the action and sometimes the path.
  for (const id of [401, 403, 404, 502, 503, 504]) {
    for (const detail of [
      `metadata: Update series ${id} metadata failed at http://kavita:5000/api/Series/metadata: HTTP 500 - Object reference not set to an instance of an object.`,
      `metadata: Get series ${id} failed at http://kavita:5000/api/Series/${id}: HTTP 500.`,
      `Update volume ${id} cover failed at http://kavita:5000/api/Upload/volume: HTTP 400 - Invalid image.`,
    ]) {
      assert.equal(
        friendlyActivityError(detail),
        detail,
        `id ${id} was read as a status`
      );
    }
  }
  // The real status still decides, wherever the id sits.
  assert.equal(
    friendlyActivityError(
      "metadata: Update series 12 metadata failed at http://kavita:5000/api/Series/metadata: HTTP 503."
    ),
    "Kavita didn't respond while saving metadata."
  );
  assert.equal(
    friendlyActivityError(
      "metadata: Get series 503 failed at http://kavita:5000/api/Series/503: HTTP 404. Check that the Base URL points to the Kavita server root (do not include /api)."
    ),
    "Kavita could not find this series."
  );
  assert.equal(
    friendlyActivityError(
      "metadata: Update series 404 metadata failed at http://kavita:5000/api/Series/metadata: HTTP 401. Check that the Kavita Auth Key is valid and belongs to an admin user."
    ),
    "Kavita rejected the saved Auth Key."
  );
});

test("activitySeriesId extracts valid series IDs from library links", () => {
  assert.equal(activitySeriesId("/libraries?series=103"), 103);
  assert.equal(activitySeriesId("/libraries?series=11&action=identify"), 11);
  assert.equal(activitySeriesId("/libraries?series=0"), null);
  assert.equal(activitySeriesId("/downloader?tab=downloads"), null);
});

test("formatFollowingMeta deduplicates artist-matching watch labels and handles missing values", () => {
  assert.equal(
    formatFollowingMeta({
      artists: ["Haruki Amanome"],
      pageCount: 36,
      label: "artist:haruki_amanome",
    }),
    "Haruki Amanome · 36 pages"
  );
  assert.equal(
    formatFollowingMeta({
      artists: ["Nanami Kurose"],
      pageCount: 44,
      label: "Nanami Kurose",
    }),
    "Nanami Kurose · 44 pages"
  );
  assert.equal(
    formatFollowingMeta({
      artists: ["Ren Takamori"],
      pageCount: 28,
      label: "tag:slice_of_life",
    }),
    "Ren Takamori · 28 pages · From slice of life"
  );
  assert.equal(
    formatFollowingMeta({
      artists: [],
      pageCount: 20,
      label: "Another Artist",
    }),
    "20 pages · From Another Artist"
  );
});
