import test from "node:test";
import assert from "node:assert/strict";
import { destinations } from "../src/lib/quickJump";
test("Quick jump exposes unique routes, aliases and only enabled features", () => {
  const all = Object.values(destinations(true)).flat();
  assert.equal(new Set(all.map(({ id }) => id)).size, all.length);
  for (const [term, to] of Object.entries({
    "low confidence": "/libraries/review",
    warnings: "/jobs?filter=failed",
    paths: "/settings?tab=kavita#library-folders",
    titles: "/settings?tab=sources#title-language",
    Downloads: "/downloader?tab=downloads",
    "Download settings": "/settings?tab=downloads#downloader",
    "Better editions": "/downloader?tab=better-editions",
  })) {
    assert.equal(
      all.find((item) => item.label === term || item.aliases.includes(term))
        ?.to,
      to
    );
  }
  const off = Object.values(destinations(false)).flat();
  assert.ok(off.some((d) => d.to.endsWith("#doujin-features")));
  assert.ok(!off.some((d) => d.to.includes("download")));
});
