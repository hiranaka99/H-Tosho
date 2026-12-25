import { expect, test, type Page } from "@playwright/test";
import { saveData } from "./chunks";
import { seriesDetail } from "./fixtures";
import { authenticate } from "./auth";

const APP_FILES = "**/assets/*.js";

async function signIn(page: Page, path: string) {
  // Data Saver skips the idle warm-up, so parts load only when they are opened.
  await page.addInitScript(saveData);
  await authenticate(page);
  await page.goto(path);
}

/** What an update does to an open tab: the files its bundle names are gone. */
async function removeAppFiles(page: Page) {
  await page.route(APP_FILES, (route) =>
    route.fulfill({ status: 404, body: "Not found" })
  );
  // A reload would clear this, so it shows whether the page was replaced.
  await page.evaluate(() => {
    document.documentElement.dataset.sameDocument = "yes";
  });
}

const sameDocument = (page: Page) =>
  page.evaluate(() => document.documentElement.dataset.sameDocument ?? null);

test("Identify offers a reload when its files are gone, and works after it", async ({
  page,
}) => {
  await page.route("**/api/kavita/status", (route) =>
    route.fulfill({ json: { configured: true, version: "0.9.0" } })
  );
  await page.route("**/api/kavita/libraries", (route) =>
    route.fulfill({ json: [{ id: 7, name: "Manga" }] })
  );
  await page.route("**/api/kavita/libraries/7/series", (route) =>
    route.fulfill({
      json: [
        {
          id: 31,
          name: "Shelf Series",
          bookCount: 1,
          pageCount: 100,
          cover: null,
          status: "unmatched",
          providerId: null,
          providerSeriesId: null,
          matchScore: null,
          confirmed: false,
          lastSyncedAt: null,
          dateAdded: null,
          errorMessage: null,
          artists: [],
          tags: [],
        },
      ],
    })
  );
  await page.route("**/api/series/31", (route) =>
    route.fulfill({
      json: seriesDetail({
        series: { id: 31, libraryId: 7, name: "Shelf Series" },
      }),
    })
  );
  await page.route("**/api/series/31/identify", (route) =>
    route.fulfill({
      json: {
        matched: false,
        searchedProviders: ["anilist"],
        candidates: [],
        best: null,
        errors: {},
      },
    })
  );

  await signIn(page, "/libraries/7");
  const identify = page.getByRole("button", {
    name: "Identify Shelf Series",
    exact: true,
  });
  await expect(identify).toBeVisible();
  await removeAppFiles(page);

  await identify.click();
  const message = page.getByRole("dialog", { name: "H-Tosho was updated" });
  await expect(message).toBeVisible();
  expect(await sameDocument(page)).toBe("yes");

  // The page behind it is still there, and asking again shows the message again.
  await message.getByRole("button", { name: "Not now", exact: true }).click();
  await expect(message).toBeHidden();
  await expect(identify).toBeFocused();
  await identify.click();
  await expect(message).toBeVisible();

  await page.unroute(APP_FILES);
  await message.getByRole("button", { name: "Reload", exact: true }).click();
  await expect(identify).toBeVisible();
  expect(await sameDocument(page)).toBeNull();
  await identify.click();
  await expect(
    page.getByRole("dialog").getByText("Use a provider URL", { exact: true })
  ).toBeVisible();
});

test("a page whose files are gone offers a reload in its place", async ({
  page,
}) => {
  await signIn(page, "/settings");
  await expect(
    page.getByRole("heading", { name: "Settings", exact: true })
  ).toBeVisible();
  await removeAppFiles(page);

  // Not through the sidebar, which phones keep in a drawer.
  await page.evaluate(() => {
    history.pushState(null, "", "/jobs");
    dispatchEvent(new PopStateEvent("popstate"));
  });
  const main = page.getByRole("main");
  await expect(main.getByRole("alert")).toContainText("H-Tosho was updated");
  expect(await sameDocument(page)).toBe("yes");

  await page.unroute(APP_FILES);
  await main.getByRole("button", { name: "Reload", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Tasks", exact: true })
  ).toBeVisible();
});

test("unsaved settings survive when the unsaved-changes dialog can't load", async ({
  page,
}) => {
  await signIn(page, "/settings");
  const home = page.getByRole("link", { name: "Home", exact: true });
  const openHome = async () => {
    const menu = page.getByRole("button", { name: "Open navigation" });
    if (await menu.isVisible()) await menu.click();
    await home.click();
  };
  const interval = page.getByLabel("Hours between background scans", {
    exact: true,
  });
  await expect(interval).toBeVisible();
  await interval.fill("9");
  await removeAppFiles(page);

  await openHome();
  const message = page.getByRole("dialog", { name: "H-Tosho was updated" });
  await expect(message).toBeVisible();
  expect(await sameDocument(page)).toBe("yes");

  await page.keyboard.press("Escape");
  await expect(message).toBeHidden();
  await expect(page).toHaveURL(/\/settings/);
  await expect(interval).toHaveValue("9");

  // Reloading with unsaved changes still goes through the browser's own prompt.
  await openHome();
  await expect(message).toBeVisible();
  await page.unroute(APP_FILES);
  const prompts: string[] = [];
  page.on("dialog", (prompt) => {
    prompts.push(prompt.type());
    void prompt.accept();
  });
  await message.getByRole("button", { name: "Reload", exact: true }).click();
  await expect.poll(() => sameDocument(page)).toBeNull();
  await expect(interval).toBeVisible();
  expect(prompts).toEqual(["beforeunload"]);
});

test("a change refused by a newer server offers a reload, even at sign-in", async ({
  page,
}) => {
  // A tab whose version sent no header, as before H-Tosho asked for one.
  await page.route("**/api/**", async (route) => {
    const headers = route.request().headers();
    delete headers["x-h-tosho-web-app"];
    await route.continue({ headers });
  });
  await page.addInitScript(saveData);
  await page.goto("/settings");
  await page.getByLabel("Username", { exact: true }).fill("upgrade-test");
  await page
    .getByLabel("Password", { exact: true })
    .fill("upgrade-test-password");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  const message = page.getByRole("dialog", { name: "H-Tosho was updated" });
  await expect(message).toBeVisible();
  await message.getByRole("button", { name: "Not now", exact: true }).click();
  await expect(message).toBeHidden();

  await page.unroute("**/api/**");
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
  await expect(
    page.getByRole("heading", { name: "Settings", exact: true })
  ).toBeVisible();

  // Tabs from before this check know no reload message: this text is theirs.
  const refused = await page.evaluate(async () => {
    const response = await fetch("/api/settings/poll-interval", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ hours: 7 }),
    });
    return [response.status, await response.text()] as const;
  });
  expect(refused[0]).toBe(403);
  expect(refused[1]).toContain("H-Tosho was updated. Reload the page");
});
