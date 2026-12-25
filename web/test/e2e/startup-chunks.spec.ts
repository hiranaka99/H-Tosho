import { expect, type Page } from "@playwright/test";
import { test } from "./webApp";
import { chunksMatching, saveData } from "./chunks";
import { recommendationSet } from "./fixtures";
import { authenticate } from "./auth";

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

// Endpoints only the restore, updates, Better Editions, archive, Protected Merge,
// E-Hentai account and Identify code asks for.
const featureCode =
  /\/restore-preview|\/app-update\/status|\/better-editions\/dismiss|\/cbz\/browse|\/merge-protection\/preview|\/settings\/ehentai|\/volume-covers/;

test("AuthScreen loads without feature code", async ({ page }) => {
  const paths = await openStartup(page);
  await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();
  expect(chunksMatching(paths, featureCode)).toEqual([]);
});

test("signed-in Home loads without feature code", async ({ page }) => {
  await page.route("**/api/recommendations", (route) =>
    route.fulfill({ json: recommendationSet() })
  );
  await authenticate(page);
  const paths = await openStartup(page);
  await expect(page.getByRole("main")).toBeVisible();
  await page.clock.runFor(1000);
  await expect(
    page.getByRole("heading", { name: "Home", exact: true })
  ).toBeVisible();
  expect(chunksMatching(paths, featureCode)).toEqual([]);
  await page.clock.runFor(1000);
  await expect
    .poll(() => chunksMatching(paths, /\/app-update\/status/))
    .not.toEqual([]);
});
