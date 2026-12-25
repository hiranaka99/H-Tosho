import { expect, test } from "@playwright/test";
import { downloaderSettings } from "./fixtures";
import { authenticate } from "./auth";

test("a suggested artist's Search runs on every source and Back restores Following", async ({
  page,
}) => {
  const artist = "e2e-unified";
  await page.route("**/api/watched-searches/suggestions", (route) =>
    route.fulfill({
      json: {
        items: ["Mika & Jun", artist].map((name) => ({
          artist: name,
          source: "hitomi",
          query: `artist:${name.replaceAll(" ", "_")}`,
          downloads: 4,
          liked: 0,
          titles: ["A downloaded gallery"],
          lastDownloadedAt: null,
        })),
      },
    })
  );
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({ json: downloaderSettings() })
  );
  await authenticate(page);
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  // The bare route can be Following when Discover restores the last tab.
  await page.evaluate(() =>
    sessionStorage.setItem(
      "h-tosho:downloader-state",
      JSON.stringify({ tab: "watched" })
    )
  );
  await page.goto("/downloader");
  const following = page.getByRole("tab", { name: /^Following/ });
  await expect(following).toHaveAttribute("aria-selected", "true");
  await page.getByRole("radio", { name: /All finds/ }).click();

  const main = page.getByRole("main");
  const search = (name: string) =>
    page.getByRole("link", { name: `Search for ${name}`, exact: true });
  const input = page.getByRole("combobox", { name: "Search galleries" });
  const allSources = page.getByRole("radio", {
    name: "All sources",
    exact: true,
  });
  await expect(search("Mika & Jun")).toHaveAttribute(
    "href",
    "/downloader?tab=search&source=all&artist=Mika+%26+Jun"
  );
  // Cards have estimated heights until they are first drawn, so the page can
  // change length after scrolling. Click once it has settled.
  await search(artist).scrollIntoViewIfNeeded();
  let previousScroll = -1;
  await expect
    .poll(async () => {
      const before = previousScroll;
      previousScroll = await main.evaluate((element) => element.scrollTop);
      return previousScroll === before;
    })
    .toBe(true);
  await search(artist).click();
  expect(previousScroll).toBeGreaterThan(0);
  await expect(
    page.getByRole("tab", { name: "Search", exact: true })
  ).toHaveAttribute("aria-selected", "true");
  await expect(allSources).toBeChecked();
  await expect(input).toHaveValue(`artist:"${artist}"`);
  await expect(
    page.getByText("Unified Fixture Second", { exact: true })
  ).toBeVisible();

  await page.goBack();
  await expect(following).toHaveAttribute("aria-selected", "true");
  await expect
    .poll(() => main.evaluate((element) => element.scrollTop))
    .toBe(previousScroll);
  await expect(search(artist)).toBeInViewport();

  await page.goForward();
  await expect(input).toHaveValue(`artist:"${artist}"`);
  await page.reload();
  await expect(allSources).toBeChecked();
  await expect(
    page.getByText("Unified Fixture Second", { exact: true })
  ).toBeVisible();
});
