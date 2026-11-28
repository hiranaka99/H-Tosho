/**
 * Doujin Provider sorts over HTTP: the providers payload advertises each
 * descriptor's sorts, and a search only passes a provider a sort it offers.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import type { DoujinProvider, DoujinSort } from "../src/downloader/types.js";

process.env.HTOSHO_DATA_DIR = fs.mkdtempSync(
  path.join(os.tmpdir(), "htosho-doujin-sorts-")
);
const { initDb } = await import("../src/db/index.js");
const { api } = await import("../src/routes/api.js");
const { doujinProviders } = await import("../src/downloader/providers.js");
const { doujinProviderDescriptors } =
  await import("../src/contracts/doujinProviders/index.js");
initDb();
const originals = { ...doujinProviders };
after(() => Object.assign(doujinProviders, originals));

test("the providers payload advertises each descriptor's sorts with labels", async () => {
  const response = await api.request("/doujin/providers");
  assert.equal(response.status, 200);
  const providers = (await response.json()) as Array<{
    id: keyof typeof doujinProviderDescriptors;
    sorts: Array<{ value: string; label: string }>;
  }>;
  assert.deepEqual(
    providers.map((p) => p.id),
    ["hitomi", "nhentai", "ehentai"]
  );
  for (const provider of providers)
    assert.deepEqual(
      provider.sorts,
      doujinProviderDescriptors[provider.id].sorts,
      provider.id
    );
  const nhentai = providers.find((p) => p.id === "nhentai");
  assert.deepEqual(
    nhentai?.sorts.find((s) => s.value === "popular-month"),
    { value: "popular-month", label: "Popular — this month" }
  );
});

/** A stand-in provider that records the sort each search receives. */
function recordingProvider(id: "hitomi" | "nhentai") {
  const received: Array<DoujinSort | undefined> = [];
  const provider = {
    ...originals[id],
    async search(_query: string, _limit?: number, sort?: DoujinSort) {
      received.push(sort);
      return [];
    },
    async searchPage(
      _query: string,
      _offset: number,
      _limit: number,
      sort?: DoujinSort
    ) {
      received.push(sort);
      return { items: [], total: 0 };
    },
  } satisfies DoujinProvider;
  doujinProviders[id] = provider;
  return received;
}

async function search(source: string, sort: unknown, paged = false) {
  const response = await api.request("/doujin/search", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      source,
      query: "sample",
      sort,
      ...(paged ? { offset: 0, limit: 25 } : {}),
    }),
  });
  assert.equal(response.status, 200, `${source} ${String(sort)}`);
}

test("a search passes every advertised sort through to the provider", async () => {
  const hitomi = recordingProvider("hitomi");
  const nhentai = recordingProvider("nhentai");
  for (const paged of [false, true]) {
    await search("hitomi", "popular-month", paged);
    await search("hitomi", "date-published", paged);
    await search("nhentai", "popular-month", paged);
    await search("nhentai", "popular", paged);
  }
  assert.deepEqual(hitomi, [
    "popular-month",
    "date-published",
    "popular-month",
    "date-published",
  ]);
  assert.deepEqual(nhentai, [
    "popular-month",
    "popular",
    "popular-month",
    "popular",
  ]);
});

test("a sort the provider does not offer falls back to the default without an error", async () => {
  const hitomi = recordingProvider("hitomi");
  const nhentai = recordingProvider("nhentai");
  // Hitomi's `popular` duplicates `popular-year` and is not on its menu;
  // nHentai has no publication-date or random order.
  await search("hitomi", "popular");
  await search("hitomi", "bogus");
  await search("hitomi", 7, true);
  await search("nhentai", "date-published");
  await search("nhentai", "random", true);
  assert.deepEqual(hitomi, ["default", "default", "default"]);
  assert.deepEqual(nhentai, ["default", "default"]);
});
