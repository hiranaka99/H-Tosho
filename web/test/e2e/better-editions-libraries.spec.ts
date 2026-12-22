import { expect, type Page, type Route } from "@playwright/test";
import { test } from "./webApp";
import { downloaderSettings, recommendationSet } from "./fixtures";

/** Kavita's libraries as the picker lists them; the fixture's own comes first. */
const LIBRARIES = [
  { id: 91, name: "E2E Doujinshi" },
  { id: 92, name: "E2E Anthologies" },
  { id: 93, name: "E2E Artbooks" },
];
/** A library ticked once and since deleted from Kavita. */
const DELETED_LIBRARY = 404;

async function signIn(page: Page) {
  await page.goto("/");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
}

/**
 * Connects the server to the fixture's Kavita, whose libraries the picker
 * lists, and holds back every save of the ticked libraries until the test
 * lets it through, fails it, or leaves it pending.
 */
async function setUp(page: Page, project: string) {
  const response = await page.request.post(
    `/api/__test/better-editions/${project}`
  );
  expect(response.ok()).toBeTruthy();
  await page.route("**/api/recommendations/libraries", (route) =>
    route.fulfill({ json: LIBRARIES })
  );
  const saves: { libraryIds: number[]; route: Route }[] = [];
  await page.route("**/api/doujin/better-editions/libraries", (route) => {
    if (route.request().method() === "PUT")
      saves.push({
        libraryIds: route.request().postDataJSON().libraryIds,
        route,
      });
    else void route.fallback();
  });
  return saves;
}

/** The picker's chips, by library name. */
const chip = (page: Page, name: string) =>
  page
    .getByRole("tabpanel")
    .getByRole("group", { name: "Libraries to search for better editions" })
    .getByRole("button", { name, exact: true });

test.beforeEach(async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await page.route("**/api/settings/downloader", (route) =>
    route.fulfill({ json: downloaderSettings() })
  );
});

test.afterEach(async ({ page }, testInfo) => {
  const cleanup = await page.request.delete(
    `/api/__test/better-editions/${testInfo.project.name}`
  );
  expect(cleanup.ok()).toBeTruthy();
});

test("library chips answer every click at once while saves are slow, a search uses what is ticked, and the latest choice is saved", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  await signIn(page);
  const saves = await setUp(page, testInfo.project.name);
  // Saved earlier: a library Kavita no longer has.
  const earlier = await page.request.put(
    "/api/doujin/better-editions/libraries",
    {
      data: { libraryIds: [DELETED_LIBRARY] },
    }
  );
  expect(earlier.ok()).toBeTruthy();
  const doujinshi = chip(page, "E2E Doujinshi");
  const anthologies = chip(page, "E2E Anthologies");
  const artbooks = chip(page, "E2E Artbooks");

  await page.goto("/downloader?tab=better-editions");
  await expect(doujinshi).toHaveAttribute("aria-pressed", "false");

  // A tick shows at once, and its save is still pending.
  await doujinshi.click();
  await expect(doujinshi).toHaveAttribute("aria-pressed", "true");
  await expect.poll(() => saves.length).toBe(1);
  // The other chips still answer, each click on the next render.
  await expect(anthologies).toBeEnabled();
  await anthologies.click();
  await expect(anthologies).toHaveAttribute("aria-pressed", "true");
  for (const pressed of ["true", "false", "true", "false"]) {
    await artbooks.click();
    await expect(artbooks).toHaveAttribute("aria-pressed", pressed);
  }
  await expect(doujinshi).toHaveAttribute("aria-pressed", "true");
  // One save at a time; the deleted library is not saved again.
  expect(saves.map((save) => save.libraryIds)).toEqual([[91]]);

  // A search started now covers the ticked libraries Kavita has.
  const started = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/doujin/better-editions/search")
  );
  await page.route("**/api/doujin/better-editions/search", (route) =>
    route.request().method() === "POST"
      ? route.fulfill({ status: 202, json: { id: 999_999 } })
      : route.fallback()
  );
  await page
    .getByRole("tabpanel")
    .getByRole("button", { name: "Find better editions", exact: true })
    .click();
  expect((await started).postDataJSON()).toEqual({ libraryIds: [91, 92] });

  // The first save's answer does not undo the ticks made since, which are
  // saved together next.
  await saves[0].route.continue();
  await expect.poll(() => saves.length).toBe(2);
  await expect(anthologies).toHaveAttribute("aria-pressed", "true");
  await expect(artbooks).toHaveAttribute("aria-pressed", "false");
  expect(saves[1].libraryIds).toEqual([91, 92]);
  await saves[1].route.continue();
  await expect
    .poll(async () =>
      (
        await (
          await page.request.get("/api/doujin/better-editions/libraries")
        ).json()
      ).libraryIds.toSorted((a: number, b: number) => a - b)
    )
    .toEqual([91, 92]);
  expect(saves).toHaveLength(2);

  // After a reload the saved choice is shown.
  await page.reload();
  await expect(doujinshi).toHaveAttribute("aria-pressed", "true");
  await expect(anthologies).toHaveAttribute("aria-pressed", "true");
  await expect(artbooks).toHaveAttribute("aria-pressed", "false");
});

test("a failed save says so and undoes only its own tick, keeping the ticks made since", async ({
  page,
}, testInfo) => {
  test.setTimeout(60_000);
  await signIn(page);
  const saves = await setUp(page, testInfo.project.name);
  const doujinshi = chip(page, "E2E Doujinshi");
  const anthologies = chip(page, "E2E Anthologies");

  await page.goto("/downloader?tab=better-editions");
  await doujinshi.click();
  await expect.poll(() => saves.length).toBe(1);
  await anthologies.click();
  await expect(doujinshi).toHaveAttribute("aria-pressed", "true");
  await expect(anthologies).toHaveAttribute("aria-pressed", "true");

  await saves[0].route.fulfill({
    status: 500,
    json: { error: "The database is busy" },
  });
  await expect(
    page.getByText("Could not save the libraries to search", { exact: true })
  ).toBeVisible();
  await expect(doujinshi).toHaveAttribute("aria-pressed", "false");
  await expect(anthologies).toHaveAttribute("aria-pressed", "true");

  // The tick made since is saved on its own.
  await expect.poll(() => saves.length).toBe(2);
  expect(saves[1].libraryIds).toEqual([92]);
  await saves[1].route.continue();
  await expect
    .poll(
      async () =>
        (
          await (
            await page.request.get("/api/doujin/better-editions/libraries")
          ).json()
        ).libraryIds
    )
    .toEqual([92]);

  await page.reload();
  await expect(doujinshi).toHaveAttribute("aria-pressed", "false");
  await expect(anthologies).toHaveAttribute("aria-pressed", "true");
});
