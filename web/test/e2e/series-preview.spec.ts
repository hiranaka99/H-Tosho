import { expect, test, type Page } from "@playwright/test";
import { recommendationSet } from "./fixtures";
import { requestsSettled } from "./libraryPage";

const name = "Preview Fixture";
const folder = `/library/${name}`;
const first = `${folder}/Chapter 1.cbz`;
const second = `${folder}/Chapter 2.cbz`;
const third = `${folder}/Chapter 3.cbz`;
const listingPath = "/api/cbz/series/21";
const chapterOnePages = ["001.png", "002.png", "003.png"];
const chapterTwoPages = ["001.png", "002.png"];

async function previewFixture(
  page: Page,
  {
    files = [first, second, third],
    firstImages = chapterOnePages,
  }: { files?: string[]; firstImages?: string[] | null } = {}
) {
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({ json: [{ id: 7, name: "Manga", seriesCount: 1 }] })
  );
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({
      json: [{ id: 21, libraryId: 7, name, status: "unmatched" }],
    })
  );
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );

  const listings: URLSearchParams[] = [];
  const imageLists: Array<string | null> = [];
  const listing = {
    seriesId: 21,
    name,
    dir: folder,
    reason: null,
    files,
    unlisted: [],
    chapterNumbers: {},
    firstImages,
  };
  await page.route(
    (url) => url.pathname === listingPath,
    (route) => {
      listings.push(new URL(route.request().url()).searchParams);
      return route.fulfill({ json: listing });
    }
  );
  await page.route("**/api/cbz/images?*", (route) => {
    const path = new URL(route.request().url()).searchParams.get("path");
    imageLists.push(path);
    return route.fulfill({
      json: {
        path,
        images: path === first ? chapterOnePages : chapterTwoPages,
      },
    });
  });
  await page.route("**/api/cbz/page?*", (route) =>
    route.fulfill({
      contentType: "image/svg+xml",
      body: `<svg xmlns="http://www.w3.org/2000/svg" width="120" height="180"><rect width="120" height="180" fill="#395d65"/></svg>`,
    })
  );

  await page.goto("/libraries/7");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  return { listings, imageLists, listing };
}

async function openPreviewMenu(page: Page) {
  await page.getByRole("button", { name: `Actions for ${name}` }).click();
  return page.getByRole("menuitem", { name: "Preview pages" });
}

test("a cold preview opens chapter 1 with a single initial metadata response", async ({
  page,
}) => {
  const { listings, imageLists } = await previewFixture(page);
  await (await openPreviewMenu(page)).press("Enter");

  const dialog = page.getByRole("dialog", { name: `Preview · ${name}` });
  await expect(
    dialog.getByRole("combobox", { name: "Preview chapter" })
  ).toHaveValue("0");
  await expect(
    dialog.getByRole("img", { name: `Page 1 of 3 from ${name}` })
  ).toHaveJSProperty("naturalWidth", 120);
  await requestsSettled(page);
  expect(listings.map(Object.fromEntries)).toEqual([
    { chapters: "false", includeFirstImages: "true" },
  ]);
  expect(imageLists).not.toContain(first);
});

test("the reader prefetches the next chapter and reuses its image list on switch", async ({
  page,
}) => {
  const { imageLists } = await previewFixture(page);
  const chapterTwo = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return (
      url.pathname === "/api/cbz/images" &&
      url.searchParams.get("path") === second
    );
  });
  await (await openPreviewMenu(page)).press("Enter");
  const dialog = page.getByRole("dialog", { name: `Preview · ${name}` });
  const chapters = dialog.getByRole("combobox", { name: "Preview chapter" });
  await expect(chapters).toHaveValue("0");
  await (await chapterTwo).finished();
  expect(imageLists).toEqual([second]);

  await chapters.selectOption("1");
  await expect(
    dialog.getByRole("img", { name: `Page 1 of 2 from ${name}` })
  ).toHaveJSProperty("naturalWidth", 120);
  await expect.poll(() => imageLists).toEqual([second, third]);
});

test("hovering Preview pages starts a listing the reader reuses", async ({
  page,
}) => {
  const { listings, imageLists } = await previewFixture(page);
  const action = await openPreviewMenu(page);
  const prefetched = page.waitForResponse(
    (response) => new URL(response.url()).pathname === listingPath
  );
  await action.hover();
  await prefetched;
  const dialog = page.getByRole("dialog", { name: `Preview · ${name}` });
  await expect(dialog).toHaveCount(0);

  await action.click();
  await expect(
    dialog.getByRole("img", { name: `Page 1 of 3 from ${name}` })
  ).toHaveJSProperty("naturalWidth", 120);
  await requestsSettled(page);
  expect(listings.map(Object.fromEntries)).toEqual([
    { chapters: "false", includeFirstImages: "true" },
  ]);
  expect(imageLists).not.toContain(first);
});

test("the reader remembers each chapter's page and reopens chapter 1 at its available page", async ({
  page,
}) => {
  const { listing } = await previewFixture(page);
  const open = async () => (await openPreviewMenu(page)).press("Enter");
  const dialog = page.getByRole("dialog", { name: `Preview · ${name}` });
  const close = () =>
    dialog.getByRole("button", { name: "Close dialog" }).click();
  const chapters = dialog.getByRole("combobox", { name: "Preview chapter" });
  const pages = dialog.getByRole("combobox", { name: "Preview page" });

  await open();
  await pages.selectOption({ label: "3" });
  await chapters.selectOption("1");
  await expect(
    dialog.getByRole("img", { name: `Page 1 of 2 from ${name}` })
  ).toBeVisible();
  await pages.selectOption({ label: "2" });
  await chapters.selectOption("0");
  await expect(pages).toHaveValue("2");
  await chapters.selectOption("1");
  await expect(pages).toHaveValue("1");
  await close();

  await open();
  await expect(chapters).toHaveValue("0");
  await expect(pages).toHaveValue("2");
  await close();

  listing.firstImages = chapterOnePages.slice(0, 2);
  await page.clock.setFixedTime(new Date(Date.now() + 60_000));
  await open();
  await expect(chapters).toHaveValue("0");
  await expect(
    dialog.getByRole("img", { name: `Page 2 of 2 from ${name}` })
  ).toHaveJSProperty("naturalWidth", 120);
  await expect(pages).toHaveValue("1");
});

test("an unreadable first archive keeps the chapter picker and can be retried", async ({
  page,
}) => {
  const { listing, listings, imageLists } = await previewFixture(page, {
    firstImages: null,
  });
  await (await openPreviewMenu(page)).press("Enter");
  const dialog = page.getByRole("dialog", { name: `Preview · ${name}` });
  const chapters = dialog.getByRole("combobox", { name: "Preview chapter" });
  const error = dialog.getByText("Could not load archive pages");
  await expect(error).toBeVisible();
  await chapters.selectOption("1");
  await expect(
    dialog.getByRole("img", { name: `Page 1 of 2 from ${name}` })
  ).toHaveJSProperty("naturalWidth", 120);
  await chapters.selectOption("0");
  await expect(error).toBeVisible();

  listing.firstImages = chapterOnePages;
  await dialog.getByRole("button", { name: "Retry" }).click();
  await expect(
    dialog.getByRole("img", { name: `Page 1 of 3 from ${name}` })
  ).toHaveJSProperty("naturalWidth", 120);
  expect(listings).toHaveLength(2);
  expect(imageLists).not.toContain(first);
});

test("an empty series folder shows the existing empty state", async ({
  page,
}) => {
  const { imageLists } = await previewFixture(page, {
    files: [],
    firstImages: null,
  });
  await (await openPreviewMenu(page)).press("Enter");
  const dialog = page.getByRole("dialog", { name: `Preview · ${name}` });
  await expect(dialog.getByText("No .cbz files")).toBeVisible();
  await requestsSettled(page);
  expect(imageLists).toEqual([]);
});
