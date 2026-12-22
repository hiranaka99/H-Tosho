import assert from "node:assert/strict";
import { test } from "node:test";
import { formatEta } from "../src/lib/format.js";
import {
  downloadErrorHelp,
  retryWaitReason,
} from "../src/lib/downloadErrors.js";

test("formatEta formats remaining time cleanly and ignores invalid inputs", () => {
  assert.equal(formatEta(0, 1000), "");
  assert.equal(formatEta(-50, 1000), "");
  assert.equal(formatEta(1000, 0), "");
  assert.equal(formatEta(1000, null), "");
  assert.equal(formatEta(1000, -10), "");

  assert.equal(formatEta(15_000, 1000), "~15s left");
  assert.equal(formatEta(60_000, 1000), "~1m left");
  assert.equal(formatEta(130_000, 1000), "~2m 10s left");
  assert.equal(formatEta(3_600_000, 1000), "~1h left");
  assert.equal(formatEta(3_900_000, 1000), "~1h 5m left");
  // 1h 59m 59s rounds up to 2h left, never 1h 60m left.
  assert.equal(formatEta(7_199_000, 1000), "~2h left");
});

test("downloadErrorHelp handles quota and disk-full codes and legacy messages", () => {
  const quota = downloadErrorHelp("HTTP 509", "quota", "E-Hentai");
  assert.match(quota.message, /E-Hentai/i);
  assert.match(quota.message, /quota/i);
  assert.equal(quota.settings, undefined);

  const diskFull = downloadErrorHelp("ENOSPC", "disk-full", "Hitomi.la");
  assert.match(diskFull.message, /disk space/i);
  assert.equal(diskFull.settings, true);

  // Legacy untyped message fallbacks
  assert.match(
    downloadErrorHelp("ENOSPC: no space left on device").message,
    /disk space/i
  );
  assert.equal(downloadErrorHelp("EDQUOT").settings, true);
  assert.match(
    downloadErrorHelp("HTTP 509 image quota exhausted", null, "E-Hentai")
      .message,
    /E-Hentai/i
  );
});

test("an uncoded failure is explained by the status it states, not by digits in an id", () => {
  // A removed gallery whose id holds the digits of a refusal.
  const removed = downloadErrorHelp(
    "HTTP 404 from https://ltn.example.test/galleries/3403129.js",
    null,
    "Hitomi.la"
  );
  assert.match(removed.message, /could not finish/);
  assert.equal(removed.settings, undefined);
  for (const id of ["401", "403", "429", "509", "502"]) {
    const message = `HTTP 404 from https://ltn.example.test/galleries/${id}.js`;
    assert.match(downloadErrorHelp(message).message, /could not finish/);
    assert.equal(
      retryWaitReason(message, null, "Hitomi.la"),
      "Hitomi.la could not be reached."
    );
  }
  assert.match(downloadErrorHelp("403").message, /denied access/);
  assert.match(
    downloadErrorHelp("HTTP 429 from https://example.test/509.js").message,
    /too many requests/
  );
  assert.match(
    downloadErrorHelp("Could not find any images for Hitomi gallery 3429017.")
      .message,
    /could not finish/
  );
  assert.match(
    downloadErrorHelp("Could not find any images for Hitomi gallery 1509222.")
      .message,
    /could not finish/
  );
  assert.match(
    downloadErrorHelp("Could not find any images for Hitomi gallery 3150287.")
      .message,
    /could not finish/
  );

  // A stated status still decides.
  assert.match(
    downloadErrorHelp("nHentai gallery fetch failed (HTTP 403)").message,
    /denied access/
  );
  assert.match(
    downloadErrorHelp("Download failed: HTTP 429").message,
    /too many requests/
  );
  assert.match(
    downloadErrorHelp("Download failed: HTTP 503").message,
    /temporarily unavailable/
  );
  assert.equal(
    retryWaitReason("Download failed: HTTP 429", null, "nHentai"),
    "nHentai is limiting requests."
  );
  assert.equal(
    retryWaitReason("Download failed: HTTP 502", null, "nHentai"),
    "nHentai is temporarily unavailable."
  );
  assert.equal(
    retryWaitReason("fetch failed for gallery 3429502", null, "Hitomi.la"),
    "Hitomi.la could not be reached."
  );
});
