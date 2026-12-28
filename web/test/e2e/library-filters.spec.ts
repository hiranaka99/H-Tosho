import { expect, test, type Locator } from "@playwright/test";
import { authenticate } from "./auth";
import { matchedRow, seriesDetail, seriesRow } from "./fixtures";
import { mockKavita } from "./libraryPage";

async function expectJoined(group: Locator, count: number) {
  const buttons = group.getByRole("button");
  await expect(buttons).toHaveCount(count);
  await group.evaluate(() => document.fonts.ready);
  expect(await group.evaluate((el) => el.clientHeight)).toBeGreaterThanOrEqual(
    44
  );
  const bounds = await buttons.evaluateAll((items) =>
    items.map((item) => {
      const { top, left, right } = item.getBoundingClientRect();
      return { top, left, right };
    })
  );
  for (const [i, rect] of bounds.entries()) {
    expect(rect.top).toBe(bounds[0].top);
    if (i)
      expect(Math.abs(rect.left - bounds[i - 1].right)).toBeLessThanOrEqual(1);
  }
  expect(await group.evaluate((el) => el.scrollWidth - el.clientWidth)).toBe(0);
}

test("status and provider filters stay joined on a narrow phone", async ({
  page,
}) => {
  await page.setViewportSize({ width: 320, height: 740 });
  const series = { id: 21, libraryId: 7, name: "Autumn Letters" };
  await mockKavita(page, [
    seriesRow(series),
    matchedRow({
      id: 22,
      name: "Blue Harbour",
      confirmed: false,
      matchScore: 0.5,
    }),
    matchedRow({ id: 23, name: "Distant Bells" }),
    seriesRow({ id: 24, name: "Copper Lanterns", status: "failed" }),
  ]);
  const candidates = ["anilist", "mangadex", "myanimelist"].map(
    (providerId) => ({
      providerId,
      providerSeriesId: "21",
      title: series.name,
      score: 0.9,
      type: "MANGA",
    })
  );
  await page.route("**/api/series/21", (route) =>
    route.fulfill({ json: seriesDetail({ series, kavita: {} }) })
  );
  await page.route("**/api/series/21/identify", (route) =>
    route.fulfill({
      json: { matched: true, candidates, best: candidates[0], errors: {} },
    })
  );
  await authenticate(page);
  await page.goto("/libraries/7");
  const status = page.getByRole("group", { name: "Filter by match status" });
  await expectJoined(status, 5);
  await status.getByRole("button", { name: "Unmatched 1" }).click();
  await page
    .getByRole("button", { name: "Identify Autumn Letters", exact: true })
    .click();
  const providers = page.getByRole("group", {
    name: "Filter matches by provider",
  });
  await expectJoined(providers, 4);
  await providers.getByRole("button", { name: "MyAnimeList 1" }).click();
  await expect(page.locator("[data-candidate-key]")).toHaveCount(1);
});
