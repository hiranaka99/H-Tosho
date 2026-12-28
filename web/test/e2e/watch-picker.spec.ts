import { test, expect } from "@playwright/test";
import { authenticate } from "./auth";
test("Long watch lists search locally, preserve duplicate names and commit one selection", async ({
  page,
}) => {
  await authenticate(page);
  const reads: string[] = [];
  await page.route("**/api/watched-searches/feed?*", (route) => {
    reads.push(route.request().url());
    return route.fulfill({
      json: {
        items: [],
        total: 0,
        inboxCount: 0,
        historyCount: 0,
        watches: Array.from({ length: 12 }, (_, i) => ({
          id: i + 1,
          source: "hitomi",
          watchLabel: i < 2 ? "Twin" : "Watch " + i,
          query: "artist:" + i,
          removed: i === 1,
        })),
      },
    });
  });
  await page.goto("/downloader?tab=watched");
  const picker = page.getByRole("combobox", {
    name: "Filter discoveries by watch",
  });
  await picker.click();
  const search = page
    .getByRole("dialog", { name: "Choose watch" })
    .getByRole("combobox");
  const before = reads.length;
  await search.fill("Twin");
  await expect(page.getByRole("option", { name: /Twin/ })).toHaveCount(2);
  expect(reads).toHaveLength(before);
  await search.press("ArrowDown");
  await search.press("Enter");
  await expect(picker).toContainText("removed watch");
  await expect
    .poll(() => reads.some((url) => url.includes("searchId=2")))
    .toBe(true);
  await picker.click();
  await search.fill("Hitomi");
  await search.press("Escape");
  await expect(picker).toContainText("removed watch");
  await page.getByRole("button", { name: "Clear filters" }).click();
  await expect(picker).toHaveText("All watches");
});
