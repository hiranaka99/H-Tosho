import { expect, test } from "@playwright/test";
import { downloaderSettings } from "./fixtures";

test("suggested artists open every search scope and Back restores Following", async ({
  page,
}) => {
  const artist = "Mika & Jun";
  const unifiedArtist = "e2e-unified";
  const nativeRequests: unknown[] = [];
  await page.route("**/api/watched-searches/suggestions", (route) =>
    route.fulfill({
      json: {
        items: [artist, unifiedArtist].map((name) => ({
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
  await page.route("**/api/doujin/search", async (route) => {
    nativeRequests.push(route.request().postDataJSON());
    await route.fulfill({ json: { items: [], total: 0 } });
  });
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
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
  const searchButton = (artistName: string) =>
    page.getByRole("button", { name: `Search for ${artistName}`, exact: true });
  const searchMenu = (artistName: string) =>
    page.getByRole("list", {
      name: `Search sources for ${artistName}`,
      exact: true,
    });
  const input = page.getByRole("combobox", { name: "Search galleries" });
  const trigger = searchButton(artist);
  const menu = searchMenu(artist);
  await trigger.scrollIntoViewIfNeeded();
  await trigger.press("Enter");
  await expect(menu).toBeVisible();
  const menuBounds = await menu.boundingBox();
  const viewport = page.viewportSize();
  expect(
    menuBounds &&
      viewport &&
      menuBounds.x >= 0 &&
      menuBounds.x + menuBounds.width <= viewport.width
  ).toBe(true);
  expect(
    menuBounds &&
      viewport &&
      menuBounds.y >= 0 &&
      menuBounds.y + menuBounds.height <= viewport.height
  ).toBe(true);
  await trigger.press("Tab");
  await expect(menu.getByRole("link", { name: "All sources" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();

  for (const [label, source, query] of [
    ["Hitomi.la", "hitomi", "artist:Mika_&_Jun"],
    ["nHentai", "nhentai", `artist:"${artist}"`],
    ["E-Hentai", "ehentai", `artist:"${artist}"`],
    ["All sources", "all", `artist:"${unifiedArtist}"`],
  ]) {
    const artistName = source === "all" ? unifiedArtist : artist;
    await searchButton(artistName).click();
    const previousScroll = await main.evaluate((element) => element.scrollTop);
    expect(previousScroll).toBeGreaterThan(0);
    await searchMenu(artistName)
      .getByRole("link", { name: label, exact: true })
      .click();
    await expect(
      page.getByRole("tab", { name: "Search", exact: true })
    ).toHaveAttribute("aria-selected", "true");
    await expect(
      page.getByRole("radio", { name: label, exact: true })
    ).toBeChecked();
    await expect(input).toHaveValue(query);

    if (source === "all") {
      await expect(
        page.getByText("Unified Fixture Second", { exact: true })
      ).toBeVisible();
      await expect(
        page.getByLabel("Provider status for this search")
      ).toContainText("Save your E-Hentai/ExHentai account");
    } else if (source === "ehentai") {
      await expect(page.getByText("Set up E-Hentai search")).toBeVisible();
      await expect(
        page.getByRole("link", { name: "Settings", exact: true }).last()
      ).toHaveAttribute("href", "/settings?tab=sources#ehentai-account");
    } else {
      await expect
        .poll(() => nativeRequests.at(-1))
        .toMatchObject({ source, query, offset: 0 });
    }

    await page.goBack();
    await expect(following).toHaveAttribute("aria-selected", "true");
    await expect
      .poll(() => main.evaluate((element) => element.scrollTop))
      .toBe(previousScroll);
    await expect(searchButton(artistName)).toBeInViewport();
  }
  expect(nativeRequests).toHaveLength(2);

  await page.goForward();
  await expect(input).toHaveValue(`artist:"${unifiedArtist}"`);
  await page.reload();
  await expect(
    page.getByRole("radio", { name: "All sources", exact: true })
  ).toBeChecked();
  await expect(
    page.getByText("Unified Fixture Second", { exact: true })
  ).toBeVisible();

  // A saved account lets the same E-Hentai option run the native query.
  await page.route("**/api/settings/ehentai", (route) =>
    route.fulfill({
      json: {
        site: "e-hentai",
        revision: 1,
        configured: true,
        hasIgneous: false,
        sessionError: null,
        eHentai: { state: "untested", testedAt: null },
        exHentai: { state: "untested", testedAt: null },
      },
    })
  );
  await page.goBack();
  await expect(following).toHaveAttribute("aria-selected", "true");
  await trigger.click();
  await menu.getByRole("link", { name: "E-Hentai", exact: true }).click();
  await expect
    .poll(() => nativeRequests.at(-1))
    .toMatchObject({
      source: "ehentai",
      query: `artist:"${artist}"`,
      offset: 0,
    });
});
