import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import { chunksMatching, saveData } from "./chunks";
import { recommendationSet } from "./fixtures";

async function openStartup(page: Page) {
  // A paused clock keeps idle warming separate from initial route requests.
  // Record requests directly because the clock replaces the Performance API.
  const paths: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (/^\/assets\/[\w-]+\.js$/.test(path)) paths.push(path);
  });
  const now = Date.now();
  await page.clock.install({ time: now });
  await page.clock.pauseAt(now + 1000);
  await page.addInitScript(saveData);
  await page.goto("/");
  // Home is preloaded even while AuthScreen checks the session.
  await expect
    .poll(() => chunksMatching(paths, /Waiting for you/))
    .not.toEqual([]);
  expect(chunksMatching(paths, /Sign in to manage your library/)).not.toEqual(
    []
  );
  return paths;
}

// Distinct response fields from restore, updates, Better Editions and CBZ
// validators, plus the volume cover endpoint used by Identify.
const featureCode =
  /nativeLockFields:|canUpdateInApp:|ownedCopies:|chapterNumbers:|\/volume-covers/;

test("AuthScreen loads without feature validators", async ({ page }) => {
  const paths = await openStartup(page);
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  expect(chunksMatching(paths, featureCode)).toEqual([]);
});

test("signed-in Home loads without feature validators", async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await expect(
    await page.request.post("/api/auth/login", {
      data: { username: "upgrade-test", password: "upgrade-test-password" },
    })
  ).toBeOK();
  const paths = await openStartup(page);
  await expect(page.getByRole("main")).toBeVisible();
  await page.clock.runFor(1000);
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  expect(chunksMatching(paths, featureCode)).toEqual([]);
  await page.clock.runFor(1000);
  await expect
    .poll(() => chunksMatching(paths, /canUpdateInApp:/))
    .not.toEqual([]);
});
